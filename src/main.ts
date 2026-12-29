import { analyzeCloseDrift, type DriftFinding, type DriftReport } from "./engine";
import { formatCents, parseAmountToCents } from "./money";
import {
  detectColumns,
  normalizeRows,
  parseSpreadsheetFile,
} from "./parser";
import { SAMPLE_CLOSE_CSV } from "./sample";
import {
  accountsFromFinding,
  evaluateSignOff,
  exportAuditCsv,
  exportAuditJson,
  listFileSetSignOffs,
  listRememberedCompanies,
  loadSignOffsForBooks,
  matchSignOff,
  moveFileSetSignOffsToCompany,
  normalizeCompanyName,
  reaskReasonLabel,
  rememberCompany,
  removeSignOffForBooks,
  saveSignOffForBooks,
  type BooksKind,
  type SignOffEvaluation,
  type SignOffRecord,
} from "./signoff";
import type { CloseRow, ColumnMapping, ParsedSheet, ParseResult } from "./types";

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(
  label: string,
  className: string,
  onClick: () => void,
): HTMLButtonElement {
  const node = el("button", className, label);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

function plural(count: number, singular: string, pluralWord = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

function todayIsoDate(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

let sheets: ParsedSheet[] = [];
let headers: string[] = [];
let mapping: ColumnMapping | null = null;
let parsed: ParseResult | null = null;
let report: DriftReport | null = null;
let thresholdCents = 2500;
let includeRounding = false;
let booksKind: BooksKind = "files";
let activeCompany = "";
let signOffs: SignOffRecord[] = [];
let activeSignOffFingerprint: string | null = null;
let loadErrors: string[] = [];
let resolvedOpen = false;
let loadingFiles = false;

const app = document.getElementById("app");
if (!app) throw new Error("Missing #app root element");

const shell = el("div", "page-shell");
const masthead = el("header", "masthead");
const mastheadCopy = el("div", "masthead-copy");
const title = el("h1", "site-title", "6-Month Reconciliation Drift Checker");
const subtitle = el("p", "site-subtitle", "Same Difference, New Name");
const deck = el(
  "p",
  "site-deck",
  "Spot the same dollar amount under a new description, a bouncing sign-flip, or a quiet rounding drift across the last six closes.",
);
mastheadCopy.append(title, subtitle, deck);

const dropzone = el("div", "dropzone");
dropzone.setAttribute("aria-label", "Upload close files");
const dropzoneTitle = el("p", "dropzone-title", "Drop close files here");
const privacyNote = el(
  "p",
  "privacy-note",
  "Runs 100% in your browser — no file upload",
);
const dropzoneActions = el("div", "dropzone-actions");
const fileInput = el("input", "file-input");
fileInput.type = "file";
fileInput.multiple = true;
fileInput.accept = ".csv,.xlsx";
fileInput.setAttribute("aria-label", "Choose CSV or XLSX close files");
const sampleButton = button("Load 6-Month Sample Close", "btn btn-primary", () => {
  void loadFiles(
    [
      new File([SAMPLE_CLOSE_CSV], "brad-6-month-sample-close.csv", {
        type: "text/csv",
      }),
    ],
    "sample",
  );
});
dropzoneActions.append(fileInput, sampleButton);
const dropStatus = el("div", "drop-status");
dropStatus.setAttribute("aria-live", "polite");
dropzone.append(dropzoneTitle, privacyNote, dropzoneActions, dropStatus);
masthead.append(mastheadCopy, dropzone);

const workspace = el("main", "workspace");
workspace.hidden = true;

const mappingRoot = el("div", "mapping-root");
const controlsBar = el("section", "panel controls-bar");
controlsBar.setAttribute("aria-label", "Analysis controls");

const thresholdCluster = el("div", "control-cluster");
const thresholdField = el("label", "control-field");
const thresholdLabel = el("span", "control-label", "Minimum Dollar Threshold ($)");
const thresholdInput = el("input", "threshold-input money");
thresholdInput.type = "number";
thresholdInput.min = "0";
thresholdInput.step = "0.01";
thresholdInput.value = "25";
thresholdInput.inputMode = "decimal";
thresholdField.append(thresholdLabel, thresholdInput);
const hiddenCount = el("p", "helper-text", "0 items below the floor hidden");
thresholdCluster.append(thresholdField, hiddenCount);

const roundingCluster = el("div", "control-cluster toggle-cluster");
const roundingLabel = el("label", "toggle-label");
const roundingToggle = el("input", "toggle-input");
roundingToggle.type = "checkbox";
const roundingText = el("span", "toggle-text", "Within-$1 Rounding List");
roundingLabel.append(roundingToggle, roundingText);
const roundingHelper = el(
  "p",
  "helper-text",
  "Off by default so the first run stays clean",
);
roundingCluster.append(roundingLabel, roundingHelper);

const companyCluster = el("div", "control-cluster company-cluster");
const companyField = el("label", "control-field company-field");
const companyLabel = el("span", "control-label", "Company or books");
const companyInput = el("input", "company-input");
companyInput.type = "text";
companyInput.setAttribute("list", "remembered-companies");
companyInput.setAttribute("aria-label", "Company or books name");
companyInput.placeholder = "Name to carry sign-offs";
companyInput.autocomplete = "off";
const companyList = el("datalist");
companyList.id = "remembered-companies";
companyField.append(companyLabel, companyInput, companyList);
const companyHelper = el(
  "p",
  "helper-text",
  "Optional. Pick a name you used before, or type a new one.",
);
companyCluster.append(companyField, companyHelper);

const exportCluster = el("div", "export-cluster");
const exportCsvButton = button("Export Audit CSV", "btn", () => {
  if (!report) return;
  downloadFile(
    "recon-drift-audit.csv",
    exportAuditCsv(report, signOffs, new Date(), exportCompanyLabel()),
    "text/csv;charset=utf-8",
  );
});
const exportJsonButton = button("Export Audit JSON", "btn", () => {
  if (!report) return;
  downloadFile(
    "recon-drift-audit.json",
    exportAuditJson(report, signOffs, new Date(), exportCompanyLabel()),
    "application/json;charset=utf-8",
  );
});
exportCsvButton.disabled = true;
exportJsonButton.disabled = true;
exportCluster.append(exportCsvButton, exportJsonButton);

controlsBar.append(companyCluster, thresholdCluster, roundingCluster, exportCluster);
const resultsRoot = el("div", "results-root");
workspace.append(mappingRoot, controlsBar, resultsRoot);

const footer = el("footer", "audit-cta");
const auditCopy = el("div", "audit-copy");
const auditTitle = el("p", "audit-title", "Sahil's $149 Silent Failure Audit");
const auditDescription = el(
  "p",
  "audit-description",
  "Read-only, with a 48-hour written report and patch recommendations. No meetings, no production writes. Fix PRs quoted separately.",
);
auditCopy.append(auditTitle, auditDescription);
const auditLinks = el("div", "audit-links");
const auditDetailsLink = el("a", "btn", "Read the audit details");
auditDetailsLink.href = "https://sahil-portfolio-14d.pages.dev/#silent-failure-audit";
auditDetailsLink.target = "_blank";
auditDetailsLink.rel = "noopener noreferrer";
const wiseLink = el("a", "btn btn-primary", "Pay $149 via Wise");
wiseLink.href = "https://wise.com/pay/r/13sEZQwK3deKoxU";
wiseLink.target = "_blank";
wiseLink.rel = "noopener noreferrer";
auditLinks.append(auditDetailsLink, wiseLink);
footer.append(auditCopy, auditLinks);

shell.append(masthead, workspace, footer);
app.append(shell);

function downloadFile(fileName: string, content: string, type: string): void {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = el("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderDropStatus(): void {
  dropStatus.replaceChildren();
  if (loadErrors.length > 0) {
    const box = el("div", "load-errors");
    box.setAttribute("role", "alert");
    box.append(
      el(
        "p",
        "load-error-title",
        loadErrors.length === 1
          ? "Could not read this file:"
          : "Could not read these files:",
      ),
    );
    const list = el("ul", "warning-list");
    for (const message of loadErrors) {
      list.append(el("li", "", message));
    }
    box.append(list);
    dropStatus.append(box);
  }
  if (sheets.length > 0 && parsed) {
    dropStatus.append(
      el(
        "p",
        "loaded-summary",
        `${plural(sheets.length, "file")} loaded — ${plural(parsed.rows.length, "row")} ready`,
      ),
    );
  }
}

function currentFindings(): DriftFinding[] {
  if (!report) return [];
  return [...report.exactRepeats, ...report.signFlips, ...report.roundingMatches];
}

function reloadSignOffs(): void {
  if (!parsed || !report) {
    signOffs = [];
    return;
  }
  signOffs = loadSignOffsForBooks(
    booksKind,
    parsed.rows,
    currentFindings(),
    activeCompany,
  );
}

function exportCompanyLabel(): string {
  if (booksKind === "sample") return "Built-in sample";
  return normalizeCompanyName(activeCompany);
}

function refreshCompanyOptions(): void {
  companyList.replaceChildren();
  for (const company of listRememberedCompanies()) {
    const option = el("option");
    option.value = company;
    companyList.append(option);
  }
}

function applyCompanyFromInput(): void {
  if (booksKind === "sample") return;
  const next = normalizeCompanyName(companyInput.value);
  companyInput.value = next;
  if (next === activeCompany) return;
  activeCompany = next;
  if (next) rememberCompany(next);
  refreshCompanyOptions();
  activeSignOffFingerprint = null;
  refreshAnalysis(false);
}

function syncCompanyControls(): void {
  const sampleLoaded = booksKind === "sample";
  companyCluster.hidden = sampleLoaded;
  companyInput.disabled = sampleLoaded;
  if (sampleLoaded) {
    companyInput.value = "";
    return;
  }
  if (
    document.activeElement !== companyInput &&
    companyInput.value !== activeCompany
  ) {
    companyInput.value = activeCompany;
  }
  refreshCompanyOptions();
}

function movableFileSetSignOffs(): SignOffRecord[] {
  if (booksKind !== "files" || !parsed || !activeCompany) return [];
  return listFileSetSignOffs(parsed.rows);
}

function signOffScopeNote(): string {
  if (booksKind === "sample") {
    return "Built-in sample. Sign-offs stay with the sample and stay separate from uploaded files.";
  }
  if (!activeCompany) {
    return "No company named. Sign-offs stay with this exact file set. Name the company or books, then move these sign-offs into that company to carry them to next month.";
  }
  if (movableFileSetSignOffs().length > 0) {
    return `Reviewing ${activeCompany}. Sign-offs saved for this exact file set are not in ${activeCompany} yet. Move them to keep them with this company. A company sign-off already saved for the same item is left unchanged. You'll be asked again after 3 months or if a new label appears. A different account appears unreviewed.`;
  }
  return `Reviewing ${activeCompany}. Sign-offs belong to this company only and carry to its later months. You'll be asked again after 3 months or if a new label appears. A different account appears unreviewed.`;
}

function renderSignOffScopeNote(): HTMLElement {
  const note = el("div", "signoff-scope-note");
  note.append(el("p", "signoff-scope-copy", signOffScopeNote()));
  const movable = movableFileSetSignOffs();
  if (movable.length > 0) {
    note.append(
      button(
        `Move this file set's sign-offs to ${activeCompany}`,
        "btn",
        () => {
          if (!parsed || !report) return;
          const result = moveFileSetSignOffsToCompany(
            parsed.rows,
            currentFindings(),
            activeCompany,
          );
          if (!result.ok) return;
          activeSignOffFingerprint = null;
          refreshAnalysis(false);
        },
      ),
    );
  }
  return note;
}

function refreshAnalysis(renderMappingBar = false): void {
  if (sheets.length === 0 || !mapping) {
    parsed = null;
    report = null;
    signOffs = [];
  } else {
    parsed = normalizeRows(sheets, mapping, 6);
    report = analyzeCloseDrift(parsed.rows, {
      minThresholdCents: thresholdCents,
      includeRounding,
      roundingToleranceCents: 100,
    });
    reloadSignOffs();
  }
  if (renderMappingBar) renderMapping();
  syncCompanyControls();
  updateControls();
  renderDropStatus();
  renderResults();
}

function updateControls(): void {
  const hidden = report?.filteredBelowThresholdCount ?? 0;
  hiddenCount.textContent = `${hidden} item${hidden === 1 ? "" : "s"} below the floor hidden`;
  const disabled = !report;
  exportCsvButton.disabled = disabled;
  exportJsonButton.disabled = disabled;
}

async function loadFiles(
  fileList: FileList | File[],
  source: BooksKind = "files",
): Promise<void> {
  if (loadingFiles) return;
  const files = Array.from(fileList);
  if (files.length === 0) return;
  loadingFiles = true;
  sampleButton.disabled = true;
  loadErrors = [];
  const loaded: ParsedSheet[] = [];
  for (const file of files) {
    try {
      loaded.push(await parseSpreadsheetFile(file));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      loadErrors.push(`${file.name}: ${message}`);
    }
  }
  if (loaded.length > 0) {
    sheets = loaded;
    headers = sheets[0]?.headers ?? [];
    mapping = detectColumns(headers);
    booksKind = source;
    activeCompany = "";
    companyInput.value = "";
    activeSignOffFingerprint = null;
    resolvedOpen = false;
    workspace.hidden = false;
    refreshAnalysis(true);
  } else {
    renderDropStatus();
  }
  loadingFiles = false;
  sampleButton.disabled = false;
}

function renderMapping(): void {
  mappingRoot.replaceChildren();
  if (!mapping || sheets.length === 0) {
    mappingRoot.hidden = true;
    return;
  }
  mappingRoot.hidden = false;
  const panel = el("section", "panel mapping-panel");
  panel.setAttribute("aria-label", "Column mapping");
  const head = el("div", "panel-head");
  head.append(el("h2", "panel-title", "Column Mapping"));
  const loadedNames = sheets.map((sheet) => sheet.fileName).join(", ");
  const fileSummary = el("p", "panel-note", loadedNames);
  head.append(fileSummary);

  const grid = el("div", "mapping-grid");
  grid.append(
    makeColumnField(
      "Period / Month",
      mapping.periodCol,
      "Use filename period",
      (value) => {
        if (!mapping) return;
        mapping = { ...mapping, periodCol: value };
        activeSignOffFingerprint = null;
        refreshAnalysis(true);
      },
    ),
    makeColumnField(
      "Amount",
      mapping.amountCol,
      "None",
      (value) => {
        if (!mapping) return;
        mapping = { ...mapping, amountCol: value };
        activeSignOffFingerprint = null;
        refreshAnalysis(true);
      },
    ),
    makeColumnField(
      "Label / Description",
      mapping.labelCol,
      "None",
      (value) => {
        if (!mapping) return;
        mapping = { ...mapping, labelCol: value };
        activeSignOffFingerprint = null;
        refreshAnalysis(true);
      },
    ),
    makeColumnField(
      "Account",
      mapping.accountCol,
      "None (optional)",
      (value) => {
        if (!mapping) return;
        mapping = { ...mapping, accountCol: value };
        refreshAnalysis(true);
      },
    ),
  );
  panel.append(head, grid);

  const warnings = parsed?.warnings ?? [];
  const warningDetails = el("details", "warning-details");
  warningDetails.append(
    el("summary", "", `Parse warnings (${warnings.length})`),
  );
  if (warnings.length === 0) {
    warningDetails.append(el("p", "helper-text", "No parse warnings."));
  } else {
    const list = el("ul", "warning-list");
    for (const warning of warnings) {
      list.append(
        el(
          "li",
          "",
          `${warning.sourceFile} row ${warning.rowNumber}: ${warning.reason}`,
        ),
      );
    }
    warningDetails.append(list);
  }
  panel.append(warningDetails);

  if (parsed && parsed.truncatedPeriods.length > 0) {
    panel.append(
      el(
        "p",
        "truncation-notice",
        `Kept the latest 6 periods. Truncated ${plural(parsed.truncatedPeriods.length, "earlier period")}: ${parsed.truncatedPeriods.join(", ")}`,
      ),
    );
  }

  mappingRoot.append(panel);
}

function makeColumnField(
  labelText: string,
  selected: number | null,
  emptyLabel: string,
  onChange: (value: number | null) => void,
): HTMLLabelElement {
  const field = el("label", "mapping-field");
  const caption = el("span", "field-label", labelText);
  const select = el("select", "select");
  const emptyOption = el("option", "", emptyLabel);
  emptyOption.value = "";
  select.append(emptyOption);
  headers.forEach((header, index) => {
    const option = el("option", "", header || `Column ${index + 1}`);
    option.value = String(index);
    select.append(option);
  });
  select.value = selected === null ? "" : String(selected);
  select.addEventListener("change", () => {
    onChange(select.value === "" ? null : Number(select.value));
  });
  field.append(caption, select);
  return field;
}

function findingEvaluation(finding: DriftFinding): SignOffEvaluation {
  return evaluateSignOff(matchSignOff(signOffs, finding), finding, new Date());
}

function isActivelyAcknowledged(finding: DriftFinding): boolean {
  return findingEvaluation(finding).status === "active";
}

function appendPriorSignOffMeta(stamp: HTMLElement, signOff: SignOffRecord): void {
  const meta = el("span", "signed-meta");
  meta.append(
    el("strong", "signed-who", signOff.reviewerName),
    el("span", "signed-date", signOff.reviewedAt),
  );
  stamp.append(meta);
  if (signOff.note) {
    stamp.append(el("p", "signed-note", signOff.note));
  }
}

function undoSignOff(finding: DriftFinding): void {
  if (!parsed) return;
  removeSignOffForBooks(
    finding.fingerprint,
    accountsFromFinding(finding),
    booksKind,
    parsed.rows,
    activeCompany,
  );
  activeSignOffFingerprint = null;
  refreshAnalysis(false);
}

function openSignOffForm(fingerprint: string): void {
  activeSignOffFingerprint = fingerprint;
  renderResults();
  const firstInput = resultsRoot.querySelector<HTMLInputElement>(
    'input[name="reviewerName"]',
  );
  firstInput?.focus();
}

function appendSignOffControl(container: HTMLElement, finding: DriftFinding): void {
  const area = el("div", "signoff-area");
  const evaluation = findingEvaluation(finding);
  const signOff = evaluation.record;

  if (evaluation.status === "active" && signOff) {
    const stamp = el("div", "signed-stamp");
    stamp.append(el("span", "badge badge-signed", "Acknowledged"));
    appendPriorSignOffMeta(stamp, signOff);
    const undoButton = button("Undo sign-off", "btn btn-quiet", () => {
      undoSignOff(finding);
    });
    area.append(stamp, undoButton);
  } else if (activeSignOffFingerprint === finding.fingerprint) {
    const form = el("form", "signoff-form");
    form.noValidate = true;

    const nameField = el("label", "form-field");
    nameField.append(el("span", "field-label", "Reviewer Name"));
    const nameInput = el("input", "text-input");
    nameInput.type = "text";
    nameInput.name = "reviewerName";
    nameInput.required = true;
    nameInput.autocomplete = "off";
    nameInput.placeholder = "Your name";
    nameField.append(nameInput);

    const dateField = el("label", "form-field");
    dateField.append(el("span", "field-label", "Date"));
    const dateInput = el("input", "text-input money");
    dateInput.type = "date";
    dateInput.name = "reviewedAt";
    dateInput.required = true;
    dateInput.value = todayIsoDate();
    dateField.append(dateInput);

    const noteField = el("label", "form-field form-field-note");
    noteField.append(el("span", "field-label", "Note"));
    const noteInput = el("input", "text-input");
    noteInput.type = "text";
    noteInput.name = "note";
    noteInput.placeholder = "Optional note";
    noteField.append(noteInput);

    const formActions = el("div", "form-actions");
    const saveButton = el("button", "btn btn-primary", "Save sign-off");
    saveButton.type = "submit";
    const cancelButton = button("Cancel", "btn btn-quiet", () => {
      activeSignOffFingerprint = null;
      renderResults();
    });
    const errorText = el("p", "form-error");
    errorText.setAttribute("role", "alert");
    errorText.hidden = true;
    formActions.append(saveButton, cancelButton);
    form.append(nameField, dateField, noteField, formActions, errorText);

    nameInput.addEventListener("input", () => nameInput.setCustomValidity(""));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const reviewerName = nameInput.value.trim();
      if (!reviewerName) {
        nameInput.setCustomValidity("Reviewer name is required");
        nameInput.reportValidity();
        nameInput.focus();
        return;
      }
      const reviewedAt = dateInput.value || todayIsoDate();
      errorText.hidden = true;
      errorText.textContent = "";
      if (!parsed) return;
      const result = saveSignOffForBooks(
        {
          fingerprint: finding.fingerprint,
          kind: finding.kind,
          amountCents: finding.amountCents,
          reviewerName,
          reviewedAt,
          note: noteInput.value.trim(),
          labels: [...finding.distinctLabels],
          accounts: accountsFromFinding(finding),
        },
        booksKind,
        parsed.rows,
        activeCompany,
      );
      if (!result.ok) {
        errorText.textContent =
          result.error ?? "Could not save sign-off. Browser storage is unavailable.";
        errorText.hidden = false;
        return;
      }
      activeSignOffFingerprint = null;
      refreshAnalysis(false);
    });

    area.append(form);
  } else {
    if (evaluation.status === "expired" && signOff) {
      const stamp = el("div", "reask-stamp");
      stamp.append(el("span", "badge badge-reask", "Re-ask"));
      for (const reason of evaluation.reaskReasons) {
        stamp.append(
          el("span", "badge badge-reask-reason", reaskReasonLabel(reason)),
        );
      }
      appendPriorSignOffMeta(stamp, signOff);
      area.append(stamp);
    }
    const knowButton = button(
      evaluation.status === "expired"
        ? "Re-confirm: I know about this one"
        : "I know about this one",
      "btn btn-accent",
      () => {
        openSignOffForm(finding.fingerprint);
      },
    );
    area.append(knowButton);
    if (evaluation.status === "expired") {
      area.append(
        button("Undo sign-off", "btn btn-quiet", () => {
          undoSignOff(finding);
        }),
      );
    }
  }

  container.append(area);
}

function renderOccurrenceList(
  occurrences: CloseRow[],
  showSigned: boolean,
): HTMLOListElement {
  const list = el("ol", "occurrence-list");
  for (const occurrence of occurrences) {
    const item = el("li", "occurrence-row");
    const period = el("span", "occ-period", occurrence.period);
    const labelWrap = el("span", "occ-label-wrap");
    labelWrap.append(el("span", "occ-label", occurrence.label));
    if (occurrence.account) {
      labelWrap.append(
        el("span", "occ-account", `Account: ${occurrence.account}`),
      );
    }
    const amount = el(
      "span",
      "occ-amount money",
      showSigned
        ? formatCents(occurrence.amountCents, { showPlus: true })
        : formatCents(occurrence.amountCents),
    );
    item.append(period, labelWrap, amount);
    list.append(item);
  }
  return list;
}

function renderExactCard(finding: DriftReport["exactRepeats"][number]): HTMLElement {
  const evaluation = findingEvaluation(finding);
  const signed = evaluation.status === "active";
  const card = el(
    "article",
    `finding-card exact-card${finding.labelChanged ? " is-label-changed" : ""}${signed ? " is-acknowledged" : ""}${evaluation.status === "expired" ? " is-reask" : ""}`,
  );
  const top = el("div", "finding-top");
  const identity = el("div", "finding-identity");
  identity.append(
    el("div", "finding-amount money", formatCents(finding.amountCents)),
  );
  const badges = el("div", "badge-row");
  if (finding.labelChanged) {
    badges.append(el("span", "badge badge-label-changed", "Label Changed"));
  }
  badges.append(
    el(
      "span",
      "badge badge-neutral",
      plural(finding.distinctPeriodCount, "period"),
    ),
  );
  identity.append(badges);
  top.append(identity);
  card.append(top);
  card.append(renderOccurrenceList(finding.occurrences, false));
  appendSignOffControl(card, finding);
  return card;
}

function renderSignFlipCard(
  finding: DriftReport["signFlips"][number],
  resolved: boolean,
): HTMLElement {
  const evaluation = findingEvaluation(finding);
  const signed = evaluation.status === "active";
  const card = el(
    "article",
    `finding-card signflip-card ${resolved ? "is-resolved" : "is-bouncing"}${signed ? " is-acknowledged" : ""}${evaluation.status === "expired" ? " is-reask" : ""}`,
  );
  const top = el("div", "finding-top");
  const identity = el("div", "finding-identity");
  identity.append(
    el("div", "finding-amount money", formatCents(finding.absCents)),
  );
  const badges = el("div", "badge-row");
  badges.append(
    el(
      "span",
      resolved ? "badge badge-resolved" : "badge badge-bouncing",
      resolved
        ? 'Likely Resolved Reversal ("Probably Fixed")'
        : 'Bouncing ("Playing Catch")',
    ),
  );
  badges.append(
    el(
      "span",
      "badge badge-neutral",
      plural(finding.distinctPeriodCount, "period"),
    ),
  );
  identity.append(badges);
  top.append(identity);
  card.append(top);
  card.append(
    el(
      "p",
      "net-sum money",
      `Net sum: ${formatCents(finding.netSumCents, { showPlus: true })}`,
    ),
  );
  card.append(renderOccurrenceList(finding.occurrences, true));
  appendSignOffControl(card, finding);
  return card;
}

function renderRoundingCard(
  finding: DriftReport["roundingMatches"][number],
): HTMLElement {
  const evaluation = findingEvaluation(finding);
  const signed = evaluation.status === "active";
  const card = el(
    "article",
    `finding-card rounding-card${signed ? " is-acknowledged" : ""}${evaluation.status === "expired" ? " is-reask" : ""}`,
  );
  const top = el("div", "finding-top");
  const identity = el("div", "finding-identity");
  identity.append(
    el("div", "finding-amount money", formatCents(finding.amountCents)),
  );
  const badges = el("div", "badge-row");
  badges.append(
    el(
      "span",
      "badge badge-rounding money",
      `Spread: ${formatCents(finding.spreadCents)}`,
    ),
  );
  badges.append(
    el(
      "span",
      "badge badge-neutral",
      plural(finding.distinctPeriodCount, "period"),
    ),
  );
  identity.append(badges);
  top.append(identity);
  const range = el(
    "p",
    "finding-range money",
    `Range: ${formatCents(finding.minCents)} to ${formatCents(finding.maxCents)}`,
  );
  card.append(top, range);
  card.append(renderOccurrenceList(finding.occurrences, false));
  appendSignOffControl(card, finding);
  return card;
}

function sectionHeading(
  titleText: string,
  count: number,
  note?: string,
): HTMLElement {
  const header = el("div", "section-heading");
  const left = el("div", "section-heading-copy");
  left.append(el("h2", "section-title", titleText));
  if (note) left.append(el("p", "section-note", note));
  header.append(left, el("span", "section-count", String(count)));
  return header;
}

function renderMetrics(
  currentReport: DriftReport,
  currentParsed: ParseResult,
): HTMLElement {
  const labelShifts = currentReport.exactRepeats.filter(
    (finding) => finding.labelChanged,
  ).length;
  const bouncing = currentReport.signFlips.filter(
    (finding) => finding.status === "bouncing",
  ).length;
  const resolved = currentReport.signFlips.filter(
    (finding) => finding.status === "likely_resolved",
  ).length;
  const allFindings: DriftFinding[] = [
    ...currentReport.exactRepeats,
    ...currentReport.signFlips,
    ...currentReport.roundingMatches,
  ];
  const acknowledged = allFindings.filter((finding) =>
    isActivelyAcknowledged(finding),
  ).length;

  const metrics = [
    {
      label: "Periods",
      value: currentParsed.periods.length,
      detail: plural(currentParsed.rows.length, "row"),
    },
    {
      label: "Exact Repeats + Label Shifts",
      value: currentReport.exactRepeats.length,
      detail: plural(labelShifts, "label shift"),
    },
    {
      label: "Bouncing Sign-Flips",
      value: bouncing,
      detail: "Playing catch",
    },
    {
      label: "Resolved Reversals",
      value: resolved,
      detail: "Probably fixed",
    },
    {
      label: "Acknowledged",
      value: acknowledged,
      detail: "Active sign-offs",
    },
  ];
  const strip = el("section", "metrics");
  strip.setAttribute("aria-label", "Summary metrics");
  for (const metric of metrics) {
    const cell = el("div", "metric");
    cell.append(
      el("span", "metric-label", metric.label),
      el("span", "metric-value money", String(metric.value)),
      el("span", "metric-detail", metric.detail),
    );
    strip.append(cell);
  }
  return strip;
}

function renderExactSection(currentReport: DriftReport): HTMLElement {
  const section = el("section", "results-section");
  const heading = sectionHeading(
    "Exact Amount Repeats",
    currentReport.exactRepeats.length,
    "Same signed amount in two or more periods. Amounts already classified as sign-flips appear only in that section.",
  );
  section.append(heading);
  if (currentReport.exactRepeats.length === 0) {
    section.append(
      el(
        "p",
        "empty-state",
        "No exact signed amounts repeat across two or more periods.",
      ),
    );
    return section;
  }
  const list = el("div", "card-stack");
  for (const finding of currentReport.exactRepeats) {
    list.append(renderExactCard(finding));
  }
  section.append(list);
  return section;
}

function renderRoundingSection(currentReport: DriftReport): HTMLElement {
  const section = el("section", "results-section");
  const heading = sectionHeading(
    "Within-$1 Rounding List",
    currentReport.roundingMatches.length,
    "Same-sign amounts within $1.00 across months.",
  );
  section.append(heading);
  if (currentReport.roundingMatches.length === 0) {
    section.append(
      el(
        "p",
        "empty-state",
        "No same-sign rounding clusters found within $1.00.",
      ),
    );
    return section;
  }
  const list = el("div", "card-stack");
  for (const finding of currentReport.roundingMatches) {
    list.append(renderRoundingCard(finding));
  }
  section.append(list);
  return section;
}

function renderSignFlipSection(currentReport: DriftReport): HTMLElement {
  const section = el("section", "results-section");
  const bouncing = currentReport.signFlips.filter(
    (finding) => finding.status === "bouncing",
  );
  const resolved = currentReport.signFlips.filter(
    (finding) => finding.status === "likely_resolved",
  );
  section.append(
    sectionHeading(
      "Sign-Flip & Bounce Detection",
      currentReport.signFlips.length,
      "Opposite signs for the same absolute amount across months.",
    ),
  );

  const bouncingList = el("div", "card-stack bouncing-stack");
  if (bouncing.length === 0) {
    bouncingList.append(
      el("p", "empty-state", "No bouncing sign-flips found."),
    );
  } else {
    for (const finding of bouncing) {
      bouncingList.append(renderSignFlipCard(finding, false));
    }
  }
  section.append(bouncingList);

  const resolvedDetails = el("details", "resolved-details");
  resolvedDetails.open = resolvedOpen;
  resolvedDetails.addEventListener("toggle", () => {
    resolvedOpen = resolvedDetails.open;
  });
  const summary = el("summary", "resolved-summary");
  summary.append(
    el("span", "resolved-summary-title", 'Likely Resolved Reversals ("Probably Fixed")'),
    el("span", "section-count", String(resolved.length)),
  );
  resolvedDetails.append(summary);
  const resolvedBody = el("div", "resolved-body");
  if (resolved.length === 0) {
    resolvedBody.append(
      el("p", "empty-state", "No likely resolved reversals found."),
    );
  } else {
    for (const finding of resolved) {
      resolvedBody.append(renderSignFlipCard(finding, true));
    }
  }
  resolvedDetails.append(resolvedBody);
  section.append(resolvedDetails);
  return section;
}

function renderResults(): void {
  resultsRoot.replaceChildren();
  if (!report || !parsed) return;
  resultsRoot.append(renderMetrics(report, parsed));
  resultsRoot.append(renderSignOffScopeNote());
  resultsRoot.append(renderExactSection(report));
  resultsRoot.append(renderSignFlipSection(report));
  if (includeRounding) {
    resultsRoot.append(renderRoundingSection(report));
  }
}

thresholdInput.addEventListener("input", () => {
  const cents = parseAmountToCents(thresholdInput.value);
  thresholdCents = cents !== null && cents >= 0 ? cents : 0;
  refreshAnalysis(false);
});

roundingToggle.addEventListener("change", () => {
  includeRounding = roundingToggle.checked;
  refreshAnalysis(false);
});

companyInput.addEventListener("change", () => {
  applyCompanyFromInput();
});
companyInput.addEventListener("blur", () => {
  applyCompanyFromInput();
});
companyInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    applyCompanyFromInput();
  }
});

fileInput.addEventListener("change", () => {
  const files = fileInput.files;
  if (files && files.length > 0) void loadFiles(files, "files");
  fileInput.value = "";
});

for (const eventName of ["dragenter", "dragover"]) {
  dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    const dragEvent = event as DragEvent;
    if (dragEvent.dataTransfer) dragEvent.dataTransfer.dropEffect = "copy";
    dropzone.classList.add("is-dragover");
  });
}
for (const eventName of ["dragleave", "drop"]) {
  dropzone.addEventListener(eventName, (event) => {
    event.preventDefault();
    dropzone.classList.remove("is-dragover");
  });
}
dropzone.addEventListener("drop", (event) => {
  const files = event.dataTransfer?.files;
  if (files && files.length > 0) void loadFiles(files, "files");
});

updateControls();
renderResults();
