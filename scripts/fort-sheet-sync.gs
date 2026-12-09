/**
 * ============================================================================
 * F.O.R.T Ledger — Google Sheets -> Supabase Real-Time Sync (Apps Script)
 * ============================================================================
 *
 * STRICT SAFETY RULES:
 *  1. ZERO DELETES: This script NEVER sends a DELETE request to any table.
 *  2. NEVER UNMARKS PAYMENTS: Clearing a cell in the sheet will NEVER mark
 *     a paid record as unpaid. Only positive payments (> 0) are synced.
 *  3. BASELINE PROTECTION FOR LOANS: Run "Initialize Loan Baseline" once
 *     before enabling auto-sync so existing loans (already in FORT) are
 *     never duplicated or double-repaid.
 *  4. IDEMPOTENT & LOGGED: Every synced cell is recorded in a "FORT_Sync_Log"
 *     tab so no loan or repayment is ever applied twice.
 *
 * SETUP (One-Time):
 *  1. Open your Google Sheet -> Extensions -> Apps Script.
 *  2. Paste this entire file into Code.gs and click Save.
 *  3. Click Project Settings (gear icon) -> Script Properties -> Add:
 *       - SUPABASE_URL       = https://<your-project>.supabase.co
 *       - SUPABASE_ANON_KEY  = <your VITE_SUPABASE_ANON_KEY>
 *       - ADMIN_USER_ID      = 02a39141-b47f-4a40-936d-34f9bb62b17b   (Lithaf)
 *  4. Reload the Google Sheet -> click menu "F.O.R.T Sync":
 *       a) Click "1. Initialize Loan Baseline (Protect Existing)" ONCE.
 *       b) Click "2. Install Real-Time Auto-Sync Trigger" ONCE (approve perms).
 *  5. Done! Whenever any of the 3 admins enters a payment, loan, or repayment
 *     in any year tab (2026, 2027, ...), FORT updates automatically!
 */

// ----------------------------------------------------------------------------
// SHEET LAYOUT CONSTANTS (Matches your 2026 tab layout)
// ----------------------------------------------------------------------------
var CONFIG = {
  // Top table: Monthly Payments
  PAYMENTS_START_ROW: 5,       // First member row (Ahsaan)
  PAYMENTS_MAX_ROW: 22,        // Stops automatically at "Gross Total"
  COL_NO: 2,                   // Col B: No
  COL_NAME: 3,                 // Col C: Name
  COL_MEMBER_ID: 4,            // Col D: Hidden Member_ID (UUID)
  PAYMENTS_FIRST_MONTH_COL: 6, // Col F: January Date (Col G = January Rs.)
  MONTHS: [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ],

  // Bottom table: Debts & Received Debts
  DEBTS_HEADER_TEXT: 'Debts & Received Debts',
  DEBTS_COL_TYPE: 5,           // Col E: "Debt" or "Rec.Debt"
  DEBTS_FIRST_DATE_COL: 7,     // Col G: First Date col (Col H = First Rs. col)
  DEBTS_LAST_COL: 32,          // Col AF (before Total col AG)
  DEFAULT_LOAN_DUE_DAYS: 30,   // Default due date = issue_date + 30 days

  // Audit log tab name
  LOG_SHEET_NAME: 'FORT_Sync_Log'
};

// ----------------------------------------------------------------------------
// CUSTOM MENU IN GOOGLE SHEETS
// ----------------------------------------------------------------------------
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('F.O.R.T Sync')
    .addItem('1. Initialize Loan Baseline (Protect Existing)', 'initializeLoanBaseline')
    .addItem('2. Install Real-Time Auto-Sync Trigger', 'installEditTrigger')
    .addSeparator()
    .addItem('Sync All Payments (Current Tab)', 'syncAllPaymentsCurrentSheet')
    .addItem('Sync New Loans & Repayments (Current Tab)', 'syncNewLoansCurrentSheet')
    .addSeparator()
    .addItem('Test Supabase Connection', 'testSupabaseConnection')
    .addToUi();
}

// ----------------------------------------------------------------------------
// INSTALLABLE ON-EDIT TRIGGER (Runs automatically when ANY admin edits!)
// ----------------------------------------------------------------------------
function installEditTrigger() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var triggers = ScriptApp.getProjectTriggers();

  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'handleSheetEdit') {
      SpreadsheetApp.getUi().alert('Real-Time Auto-Sync trigger is already installed!');
      return;
    }
  }

  ScriptApp.newTrigger('handleSheetEdit')
    .forSpreadsheet(ss)
    .onEdit()
    .create();

  SpreadsheetApp.getUi().alert(
    'Real-Time Auto-Sync installed!\n\n' +
    'Any payment, new loan, or loan repayment entered by any admin in a year tab (e.g., 2026) will now sync to F.O.R.T automatically.\n\n' +
    'Strict safety active: No records will ever be deleted.'
  );
}

/**
 * Fires automatically on every edit in the spreadsheet.
 */
function handleSheetEdit(e) {
  if (!e || !e.range) return;

  var sheet = e.range.getSheet();
  var sheetName = sheet.getName().trim();

  // Only watch 4-digit year tabs (e.g., "2026", "2027")
  if (!/^\d{4}$/.test(sheetName)) return;
  var year = parseInt(sheetName, 10);

  // Use a script lock so simultaneous edits by multiple admins never collide
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return;

  try {
    var startRow = e.range.getRow();
    var endRow = e.range.getLastRow();
    var startCol = e.range.getColumn();
    var endCol = e.range.getLastColumn();

    var debtsHeaderRow = findDebtsHeaderRow_(sheet);
    var memberMap = buildMemberMap_(sheet, debtsHeaderRow);

    for (var r = startRow; r <= endRow; r++) {
      // CASE A: Edit is inside Monthly Payments table
      if (r >= CONFIG.PAYMENTS_START_ROW && r < (debtsHeaderRow || CONFIG.PAYMENTS_MAX_ROW)) {
        var processedMonths = {};
        for (var c = startCol; c <= endCol; c++) {
          if (c < CONFIG.PAYMENTS_FIRST_MONTH_COL || c > CONFIG.PAYMENTS_FIRST_MONTH_COL + 23) continue;
          var monthIdx = Math.floor((c - CONFIG.PAYMENTS_FIRST_MONTH_COL) / 2);
          if (processedMonths[monthIdx]) continue;
          processedMonths[monthIdx] = true;
          syncSinglePaymentCell_(sheet, year, r, monthIdx);
        }
      }

      // CASE B: Edit is inside Debts & Received Debts table
      if (debtsHeaderRow && r >= debtsHeaderRow + 2) {
        var processedPairs = {};
        for (var c2 = startCol; c2 <= endCol; c2++) {
          if (c2 < CONFIG.DEBTS_FIRST_DATE_COL || c2 > CONFIG.DEBTS_LAST_COL) continue;
          var pairIdx = Math.floor((c2 - CONFIG.DEBTS_FIRST_DATE_COL) / 2);
          if (processedPairs[pairIdx]) continue;
          processedPairs[pairIdx] = true;
          var dateCol = CONFIG.DEBTS_FIRST_DATE_COL + pairIdx * 2;
          syncSingleLoanPair_(sheet, year, r, dateCol, memberMap);
        }
      }
    }
  } catch (err) {
    appendSyncLog_('ERROR', sheetName, '-', '-', 'onEdit failed: ' + err.message);
  } finally {
    lock.releaseLock();
  }
}

// ----------------------------------------------------------------------------
// PAYMENTS SYNC (Non-Destructive Upsert Only)
// ----------------------------------------------------------------------------
function syncSinglePaymentCell_(sheet, year, row, monthIdx) {
  var name = String(sheet.getRange(row, CONFIG.COL_NAME).getValue() || '').trim();
  var memberId = String(sheet.getRange(row, CONFIG.COL_MEMBER_ID).getValue() || '').trim();

  // Skip summary rows like "Gross Total", "Donations", or rows without Member_ID
  if (!memberId || !name || name.toLowerCase().indexOf('total') !== -1) return;

  var dateCol = CONFIG.PAYMENTS_FIRST_MONTH_COL + monthIdx * 2;
  var amountCol = dateCol + 1;

  var rawDate = sheet.getRange(row, dateCol).getDisplayValue();
  var rawAmount = sheet.getRange(row, amountCol).getValue();
  var amount = parsePositiveNumber_(rawAmount);

  // STRICT NO-DELETE / NO-UNMARK RULE:
  // If Rs. is empty or <= 0, do NOTHING. Never delete or mark unpaid.
  if (!amount) return;

  var monthName = CONFIG.MONTHS[monthIdx];
  var paidDate = parseSheetDate_(rawDate, year) || formatDateIso_(new Date());
  var paymentId = memberId + '_' + monthName + '_' + year;

  var cfg = getSupabaseConfig_();
  var payload = {
    id: paymentId,
    member_id: memberId,
    month: monthName,
    year: year,
    amount: amount,
    paid: true,
    paid_date: paidDate,
    marked_by: cfg.adminUserId
  };

  // Upsert into payments (never deletes!)
  supabaseRequest_(
    'POST',
    '/rest/v1/payments?on_conflict=id',
    payload,
    { Prefer: 'resolution=merge-duplicates,return=minimal' }
  );

  logActivityToFort_(
    'payment_synced',
    'Auto-synced payment from Sheet: ' + name + ' — ' + monthName + ' ' + year + ' (LKR ' + amount + ', paid ' + paidDate + ')'
  );

  appendSyncLog_(
    'PAYMENT_SYNCED',
    sheet.getName() + '!R' + row + 'C' + amountCol,
    name,
    amount,
    monthName + ' ' + year + ' (paid_date: ' + paidDate + ')'
  );
}

/**
 * Manual menu option: Sync all filled payment cells in the active year tab.
 */
function syncAllPaymentsCurrentSheet() {
  var sheet = SpreadsheetApp.getActiveSheet();
  var sheetName = sheet.getName().trim();
  if (!/^\d{4}$/.test(sheetName)) {
    SpreadsheetApp.getUi().alert('Please switch to a year tab (like "2026") first.');
    return;
  }

  var year = parseInt(sheetName, 10);
  var debtsHeaderRow = findDebtsHeaderRow_(sheet);
  var lastPaymentRow = debtsHeaderRow ? debtsHeaderRow - 1 : CONFIG.PAYMENTS_MAX_ROW;
  var count = 0;

  for (var r = CONFIG.PAYMENTS_START_ROW; r <= lastPaymentRow; r++) {
    var memberId = String(sheet.getRange(r, CONFIG.COL_MEMBER_ID).getValue() || '').trim();
    if (!memberId) continue;

    for (var m = 0; m < 12; m++) {
      var amountCol = CONFIG.PAYMENTS_FIRST_MONTH_COL + m * 2 + 1;
      var amount = parsePositiveNumber_(sheet.getRange(r, amountCol).getValue());
      if (amount) {
        syncSinglePaymentCell_(sheet, year, r, m);
        count++;
      }
    }
  }

  SpreadsheetApp.getUi().alert('Done! Synced ' + count + ' payment records for ' + year + ' (zero records deleted).');
}

// ----------------------------------------------------------------------------
// LOANS & REPAYMENTS SYNC (Strictly Additive, Baseline-Protected, FIFO)
// ----------------------------------------------------------------------------

/**
 * RUN THIS ONCE BEFORE ENABLING AUTO-SYNC!
 * Marks every currently filled Debt and Rec.Debt cell in the active year tab
 * as already handled ("BASELINE") in FORT_Sync_Log so your existing 9 active +
 * 45 settled loans in FORT are NEVER duplicated or double-repaid.
 */
function initializeLoanBaseline() {
  var sheet = SpreadsheetApp.getActiveSheet();
  var sheetName = sheet.getName().trim();
  if (!/^\d{4}$/.test(sheetName)) {
    SpreadsheetApp.getUi().alert('Please switch to your active year tab (e.g., "2026") first.');
    return;
  }

  var debtsHeaderRow = findDebtsHeaderRow_(sheet);
  if (!debtsHeaderRow) {
    SpreadsheetApp.getUi().alert('Could not find "' + CONFIG.DEBTS_HEADER_TEXT + '" in this tab.');
    return;
  }

  var memberMap = buildMemberMap_(sheet, debtsHeaderRow);
  var syncedKeys = getSyncedCellKeys_();
  var lastRow = sheet.getLastRow();
  var baselineCount = 0;

  for (var r = debtsHeaderRow + 2; r <= lastRow; r++) {
    var rowType = String(sheet.getRange(r, CONFIG.DEBTS_COL_TYPE).getValue() || '').trim().toLowerCase();
    if (rowType !== 'debt' && rowType !== 'rec.debt') continue;

    var memberInfo = resolveDebtRowMember_(sheet, r, rowType, memberMap);
    if (!memberInfo) continue;

    for (var dateCol = CONFIG.DEBTS_FIRST_DATE_COL; dateCol <= CONFIG.DEBTS_LAST_COL; dateCol += 2) {
      var rawDate = sheet.getRange(r, dateCol).getDisplayValue();
      var amount = parsePositiveNumber_(sheet.getRange(r, dateCol + 1).getValue());
      if (!amount) continue;

      var cellKey = makeCellKey_(sheetName, r, dateCol);
      if (syncedKeys[cellKey]) continue;

      appendSyncLog_(
        'BASELINE',
        cellKey,
        memberInfo.name,
        amount,
        'Existing ' + rowType + ' (' + rawDate + ') marked as baseline — untouched in FORT'
      );
      baselineCount++;
    }
  }

  SpreadsheetApp.getUi().alert(
    'Loan baseline initialized!\n\n' +
    baselineCount + ' existing Debt / Rec.Debt entries were marked as BASELINE.\n' +
    'Your existing loans in F.O.R.T were NOT modified or deleted.\n\n' +
    'Only NEW Debt and Rec.Debt entries added from now on will sync automatically.'
  );
}

/**
 * Syncs a single (Date, Rs.) pair in the Debts & Received Debts section.
 * Requires BOTH a valid Date and a positive Rs. amount so half-typed rows
 * are never synced prematurely.
 */
function syncSingleLoanPair_(sheet, year, row, dateCol, memberMap) {
  var rowType = String(sheet.getRange(row, CONFIG.DEBTS_COL_TYPE).getValue() || '').trim().toLowerCase();
  if (rowType !== 'debt' && rowType !== 'rec.debt') return;

  var rawDate = sheet.getRange(row, dateCol).getDisplayValue();
  var amount = parsePositiveNumber_(sheet.getRange(row, dateCol + 1).getValue());

  // Wait until BOTH Date and Rs. are filled in by the admin
  var isoDate = parseSheetDate_(rawDate, year);
  if (!isoDate || !amount) return;

  var cellKey = makeCellKey_(sheet.getName().trim(), row, dateCol);
  var syncedKeys = getSyncedCellKeys_();

  // Never double-apply a cell that was already synced or baselined
  if (syncedKeys[cellKey]) return;

  var memberInfo = resolveDebtRowMember_(sheet, row, rowType, memberMap);
  if (!memberInfo) {
    appendSyncLog_('SKIPPED', cellKey, 'Unknown', amount, 'Could not match Member_ID for row ' + row);
    return;
  }

  if (rowType === 'debt') {
    createLoanIfMissing_(cellKey, memberInfo, amount, isoDate, year, dateCol);
  } else if (rowType === 'rec.debt') {
    applyRepaymentFifo_(cellKey, memberInfo, amount, isoDate);
  }
}

/**
 * Inserts a new loan into Supabase `loans` table (strictly additive, duplicate-checked).
 */
function createLoanIfMissing_(cellKey, memberInfo, amount, issueDate, year, dateCol) {
  var cfg = getSupabaseConfig_();

  // Duplicate safety check: check if this member already has a loan with same issue_date & amount
  var existing = supabaseRequest_(
    'GET',
    '/rest/v1/loans?member_id=eq.' + encodeURIComponent(memberInfo.id) +
      '&issue_date=eq.' + encodeURIComponent(issueDate) +
      '&amount=eq.' + encodeURIComponent(amount) +
      '&select=id'
  );

  if (existing && existing.length > 0) {
    appendSyncLog_(
      'LOAN_EXISTS',
      cellKey,
      memberInfo.name,
      amount,
      'Matching loan already exists in FORT (' + existing[0].id + ') — skipped to avoid duplicate'
    );
    return;
  }

  var dueDate = addDaysIso_(issueDate, CONFIG.DEFAULT_LOAN_DUE_DAYS);
  var loanId = 'loan_sheet_' + year + '_' + memberInfo.id.substring(0, 8) + '_c' + dateCol;

  var payload = {
    id: loanId,
    member_id: memberInfo.id,
    amount: amount,
    issue_date: issueDate,
    due_date: dueDate,
    repaid_amount: 0,
    status: 'active',
    issued_by: cfg.adminUserId
  };

  supabaseRequest_(
    'POST',
    '/rest/v1/loans?on_conflict=id',
    payload,
    { Prefer: 'resolution=ignore-duplicates,return=minimal' }
  );

  logActivityToFort_(
    'loan_issued',
    'Auto-synced new loan from Sheet: ' + memberInfo.name + ' — LKR ' + amount + ' (issued ' + issueDate + ', due ' + dueDate + ')'
  );

  appendSyncLog_(
    'LOAN_CREATED',
    cellKey,
    memberInfo.name,
    amount,
    'Created ' + loanId + ' (issued ' + issueDate + ', due ' + dueDate + ')'
  );
}

/**
 * Applies a repayment (`Rec.Debt`) to the member's oldest active/overdue loan(s) (FIFO).
 * Never deletes any loan; only increments `repaid_amount` and updates `status` to 'repaid'.
 */
function applyRepaymentFifo_(cellKey, memberInfo, repaymentAmount, paidDate) {
  var loans = supabaseRequest_(
    'GET',
    '/rest/v1/loans?member_id=eq.' + encodeURIComponent(memberInfo.id) +
      '&status=in.(active,overdue)' +
      '&order=issue_date.asc' +
      '&select=id,amount,repaid_amount,status,issue_date'
  );

  if (!loans || loans.length === 0) {
    appendSyncLog_(
      'REPAYMENT_NO_ACTIVE_LOAN',
      cellKey,
      memberInfo.name,
      repaymentAmount,
      'No active/overdue loan found in FORT for ' + memberInfo.name + ' on ' + paidDate + ' — please review manually'
    );
    return;
  }

  var remaining = repaymentAmount;
  var notes = [];

  for (var i = 0; i < loans.length && remaining > 0; i++) {
    var loan = loans[i];
    var currentRepaid = Number(loan.repaid_amount || 0);
    var loanAmount = Number(loan.amount || 0);
    var owed = Math.max(0, loanAmount - currentRepaid);
    if (owed <= 0) continue;

    var applyNow = Math.min(owed, remaining);
    var newRepaid = currentRepaid + applyNow;
    var isFullyRepaid = newRepaid >= loanAmount;
    var newStatus = isFullyRepaid ? 'repaid' : loan.status;

    supabaseRequest_(
      'PATCH',
      '/rest/v1/loans?id=eq.' + encodeURIComponent(loan.id),
      {
        repaid_amount: newRepaid,
        status: newStatus
      },
      { Prefer: 'return=minimal' }
    );

    remaining -= applyNow;
    notes.push(loan.id + ': +' + applyNow + ' -> ' + newRepaid + '/' + loanAmount + ' (' + newStatus + ')');
  }

  logActivityToFort_(
    'loan_repayment',
    'Auto-synced loan repayment from Sheet: ' + memberInfo.name + ' — LKR ' + repaymentAmount + ' (' + paidDate + ')'
  );

  appendSyncLog_(
    'REPAYMENT_APPLIED',
    cellKey,
    memberInfo.name,
    repaymentAmount,
    notes.join('; ') + (remaining > 0 ? ' [Unallocated remainder: ' + remaining + ']' : '')
  );
}

/**
 * Manual menu option: Sync any new (non-baselined) Debt & Rec.Debt entries in current tab.
 */
function syncNewLoansCurrentSheet() {
  var sheet = SpreadsheetApp.getActiveSheet();
  var sheetName = sheet.getName().trim();
  if (!/^\d{4}$/.test(sheetName)) {
    SpreadsheetApp.getUi().alert('Please switch to a year tab (like "2026") first.');
    return;
  }

  var year = parseInt(sheetName, 10);
  var debtsHeaderRow = findDebtsHeaderRow_(sheet);
  if (!debtsHeaderRow) {
    SpreadsheetApp.getUi().alert('Could not find "' + CONFIG.DEBTS_HEADER_TEXT + '" in this tab.');
    return;
  }

  var memberMap = buildMemberMap_(sheet, debtsHeaderRow);
  var lastRow = sheet.getLastRow();

  for (var r = debtsHeaderRow + 2; r <= lastRow; r++) {
    for (var dateCol = CONFIG.DEBTS_FIRST_DATE_COL; dateCol <= CONFIG.DEBTS_LAST_COL; dateCol += 2) {
      syncSingleLoanPair_(sheet, year, r, dateCol, memberMap);
    }
  }

  SpreadsheetApp.getUi().alert('Finished checking for new loans & repayments! Check the "' + CONFIG.LOG_SHEET_NAME + '" tab for details.');
}

// ----------------------------------------------------------------------------
// HELPERS: SHEET PARSING, DATES, SUPABASE HTTP, LOGGING
// ----------------------------------------------------------------------------

function testSupabaseConnection() {
  try {
    var users = supabaseRequest_('GET', '/rest/v1/users?select=id,name&limit=5');
    SpreadsheetApp.getUi().alert(
      'Connected to F.O.R.T Supabase successfully!\n\n' +
      'Sample members found: ' + users.map(function (u) { return u.name; }).join(', ')
    );
  } catch (err) {
    SpreadsheetApp.getUi().alert('Connection failed:\n' + err.message);
  }
}

function getSupabaseConfig_() {
  var props = PropertiesService.getScriptProperties();
  var url = (props.getProperty('SUPABASE_URL') || '').replace(/\/+$/, '');
  // Prefer SUPABASE_SERVICE_ROLE_KEY (server-side only, works with strict RLS),
  // falling back to SUPABASE_ANON_KEY if not yet migrated.
  var key = props.getProperty('SUPABASE_SERVICE_ROLE_KEY') || props.getProperty('SUPABASE_ANON_KEY') || '';
  var adminUserId = props.getProperty('ADMIN_USER_ID') || '';

  if (!url || !key) {
    throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in Project Settings -> Script Properties.');
  }
  return { url: url, key: key, adminUserId: adminUserId || null };
}

/**
 * Executes a Supabase REST call.
 * STRICT SAFETY GUARD: Explicitly blocks DELETE HTTP method!
 */
function supabaseRequest_(method, path, body, extraHeaders) {
  var upperMethod = String(method || 'GET').toUpperCase();
  if (upperMethod === 'DELETE') {
    throw new Error('BLOCKED: DELETE requests are strictly prohibited by F.O.R.T sync safety policy.');
  }

  var cfg = getSupabaseConfig_();
  var headers = {
    apikey: cfg.key,
    Authorization: 'Bearer ' + cfg.key,
    'Content-Type': 'application/json'
  };
  if (extraHeaders) {
    for (var k in extraHeaders) {
      headers[k] = extraHeaders[k];
    }
  }

  var options = {
    method: upperMethod.toLowerCase(),
    headers: headers,
    muteHttpExceptions: true
  };
  if (body !== undefined && body !== null) {
    options.payload = JSON.stringify(body);
  }

  var resp = UrlFetchApp.fetch(cfg.url + path, options);
  var code = resp.getResponseCode();
  var text = resp.getContentText();

  if (code < 200 || code >= 300) {
    throw new Error('Supabase HTTP ' + code + ' on ' + upperMethod + ' ' + path + ': ' + text);
  }
  return text ? JSON.parse(text) : null;
}

function logActivityToFort_(actionType, description) {
  try {
    var cfg = getSupabaseConfig_();
    if (!cfg.adminUserId) return;
    supabaseRequest_(
      'POST',
      '/rest/v1/activity_logs',
      {
        action_type: actionType,
        description: description,
        actor_id: cfg.adminUserId
      },
      { Prefer: 'return=minimal' }
    );
  } catch (e) {
    // Non-fatal: never fail main sync if activity_logs insert fails
  }
}

function findDebtsHeaderRow_(sheet) {
  var lastRow = Math.min(sheet.getLastRow(), 60);
  var values = sheet.getRange(1, 1, lastRow, 8).getValues();
  for (var r = 0; r < values.length; r++) {
    for (var c = 0; c < values[r].length; c++) {
      if (String(values[r][c] || '').trim() === CONFIG.DEBTS_HEADER_TEXT) {
        return r + 1; // 1-indexed row
      }
    }
  }
  return null;
}

/**
 * Builds lookup maps from the top table's No & Name -> hidden Member_ID (Col D).
 */
function buildMemberMap_(sheet, debtsHeaderRow) {
  var lastPaymentRow = debtsHeaderRow ? debtsHeaderRow - 1 : CONFIG.PAYMENTS_MAX_ROW;
  var byNo = {};
  var byName = {};

  for (var r = CONFIG.PAYMENTS_START_ROW; r <= lastPaymentRow; r++) {
    var no = String(sheet.getRange(r, CONFIG.COL_NO).getValue() || '').trim();
    var name = String(sheet.getRange(r, CONFIG.COL_NAME).getValue() || '').trim();
    var id = String(sheet.getRange(r, CONFIG.COL_MEMBER_ID).getValue() || '').trim();
    if (!id) continue;

    var info = { id: id, name: name, no: no };
    if (no) byNo[no] = info;
    if (name) byName[name.toLowerCase()] = info;
  }

  return { byNo: byNo, byName: byName };
}

function resolveDebtRowMember_(sheet, row, rowType, memberMap) {
  // For "Rec.Debt", the member's No & Name are on the row immediately above ("Debt")
  var lookupRow = rowType === 'rec.debt' ? row - 1 : row;
  var no = String(sheet.getRange(lookupRow, CONFIG.COL_NO).getValue() || '').trim();
  var name = String(sheet.getRange(lookupRow, CONFIG.COL_NAME).getValue() || '').trim();

  if (no && memberMap.byNo[no]) return memberMap.byNo[no];
  if (name && memberMap.byName[name.toLowerCase()]) return memberMap.byName[name.toLowerCase()];
  return null;
}

/**
 * Parses dates like "21/7", "7/4", "17/11", "21/7/2026", or "2026-07-21" -> "YYYY-MM-DD".
 */
function parseSheetDate_(raw, defaultYear) {
  var s = String(raw || '').trim();
  if (!s) return null;

  // Already ISO: YYYY-MM-DD
  var isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (isoMatch) {
    return isoMatch[1] + '-' + pad2_(isoMatch[2]) + '-' + pad2_(isoMatch[3]);
  }

  // Day/Month or Day/Month/Year (e.g., "21/7" or "21/7/2026")
  var dmMatch = s.match(/^(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?$/);
  if (dmMatch) {
    var day = parseInt(dmMatch[1], 10);
    var month = parseInt(dmMatch[2], 10);
    var yr = dmMatch[3] ? parseInt(dmMatch[3], 10) : defaultYear;
    if (yr < 100) yr += 2000;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return yr + '-' + pad2_(month) + '-' + pad2_(day);
    }
  }
  return null;
}

function parsePositiveNumber_(val) {
  if (val === '' || val === null || val === undefined) return 0;
  var num = Number(String(val).replace(/,/g, '').trim());
  return !isNaN(num) && num > 0 ? num : 0;
}

function addDaysIso_(isoDate, days) {
  var parts = isoDate.split('-');
  var d = new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])));
  d.setUTCDate(d.getUTCDate() + days);
  return d.getUTCFullYear() + '-' + pad2_(d.getUTCMonth() + 1) + '-' + pad2_(d.getUTCDate());
}

function formatDateIso_(d) {
  return d.getFullYear() + '-' + pad2_(d.getMonth() + 1) + '-' + pad2_(d.getDate());
}

function pad2_(n) {
  return ('0' + Number(n)).slice(-2);
}

function makeCellKey_(sheetName, row, col) {
  return sheetName + '!R' + row + 'C' + col;
}

function getOrCreateLogSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var logSheet = ss.getSheetByName(CONFIG.LOG_SHEET_NAME);
  if (!logSheet) {
    logSheet = ss.insertSheet(CONFIG.LOG_SHEET_NAME);
    logSheet.appendRow(['Timestamp', 'Status', 'CellKey', 'Member', 'Amount', 'Details']);
    logSheet.setFrozenRows(1);
  }
  return logSheet;
}

function getSyncedCellKeys_() {
  var logSheet = getOrCreateLogSheet_();
  var lastRow = logSheet.getLastRow();
  var keys = {};
  if (lastRow < 2) return keys;

  var rows = logSheet.getRange(2, 2, lastRow - 1, 2).getValues(); // Status, CellKey
  for (var i = 0; i < rows.length; i++) {
    var status = String(rows[i][0] || '');
    var key = String(rows[i][1] || '');
    if (
      key &&
      (status === 'BASELINE' ||
        status === 'LOAN_CREATED' ||
        status === 'LOAN_EXISTS' ||
        status === 'REPAYMENT_APPLIED')
    ) {
      keys[key] = true;
    }
  }
  return keys;
}

function appendSyncLog_(status, cellKey, member, amount, details) {
  var logSheet = getOrCreateLogSheet_();
  logSheet.appendRow([new Date(), status, cellKey, member, amount, details]);
}
