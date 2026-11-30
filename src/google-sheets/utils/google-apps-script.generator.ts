export function generateGoogleAppsScriptCode(params: {
  webhookUrl: string;
  spreadsheetId?: string;
  worksheetName?: string;
}) {
  const { webhookUrl, spreadsheetId = '', worksheetName = '' } = params;

  return `/**
 * HiveRift CRM — Google Sheets Two-Way Sync Apps Script
 * ------------------------------------------------------
 * Installation:
 * 1. Open your Google Sheet -> Extensions -> Apps Script
 * 2. Paste this entire code into Code.gs and click Save
 * 3. Reload the Google Sheet -> You will see "HiveRift Sync" in top menu
 * 4. Run "HiveRift Sync -> Configure Script Properties" and set WEBHOOK_SECRET
 *    (Copy GOOGLE_WEBHOOK_SECRET from your CRM server / Synchronization Settings)
 * 5. Run "HiveRift Sync -> Install onEdit Trigger" and authorize permissions
 */

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('HiveRift Sync')
    .addItem('1. Configure Script Properties', 'configureHiveRiftPrompt')
    .addItem('2. Install Edit Trigger (Required)', 'installHiveRiftEditTrigger')
    .addItem('3. Sync Selected Rows Now', 'syncSelectedRowsNow')
    .addToUi();
}

function configureHiveRiftPrompt() {
  var ui = SpreadsheetApp.getUi();
  var props = PropertiesService.getScriptProperties();

  var urlResp = ui.prompt(
    'CRM Webhook URL',
    'Enter HiveRift Webhook URL (default shown):',
    ui.ButtonSet.OK_CANCEL
  );
  if (urlResp.getSelectedButton() !== ui.Button.OK) return;
  var url = urlResp.getResponseText().trim() || '${webhookUrl}';

  var secretResp = ui.prompt(
    'Integration Webhook Secret',
    'Paste GOOGLE_WEBHOOK_SECRET from HiveRift CRM:',
    ui.ButtonSet.OK_CANCEL
  );
  if (secretResp.getSelectedButton() !== ui.Button.OK) return;
  var secret = secretResp.getResponseText().trim();
  if (!secret) {
    ui.alert('Webhook secret cannot be empty.');
    return;
  }

  props.setProperties({
    HIVERIFT_WEBHOOK_URL: url,
    HIVERIFT_WEBHOOK_SECRET: secret,
    TARGET_SPREADSHEET_ID: '${spreadsheetId}',
    TARGET_WORKSHEET_NAME: '${worksheetName}',
  });
  ui.alert('Saved Script Properties securely! Now click "2. Install Edit Trigger".');
}

function installHiveRiftEditTrigger() {
  var ss = SpreadsheetApp.getActive();
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'handleHiveRiftOnEdit') {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger('handleHiveRiftOnEdit')
    .forSpreadsheet(ss)
    .onEdit()
    .create();
  SpreadsheetApp.getUi().alert('Installable onEdit trigger installed successfully!');
}

function computeHmacSignature(payloadStr, timestampStr, secret) {
  var message = timestampStr + '.' + payloadStr;
  var rawSig = Utilities.computeHmacSha256Signature(message, secret, Utilities.Charset.UTF_8);
  return rawSig.map(function (b) {
    var v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? '0' + v : v;
  }).join('');
}

function handleHiveRiftOnEdit(e) {
  if (!e || !e.range) return;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return;

  try {
    var props = PropertiesService.getScriptProperties();
    var webhookUrl = props.getProperty('HIVERIFT_WEBHOOK_URL') || '${webhookUrl}';
    var secret = props.getProperty('HIVERIFT_WEBHOOK_SECRET');
    if (!secret) return;

    // Loop prevention guard when script itself writes back crm_lead_id
    if (props.getProperty('HIVERIFT_INTERNAL_WRITE') === '1') return;

    var sheet = e.range.getSheet();
    var ss = sheet.getParent();
    var spreadsheetId = ss.getId();
    var worksheetName = sheet.getName();
    var worksheetId = String(sheet.getSheetId());

    var targetSheetName = props.getProperty('TARGET_WORKSHEET_NAME');
    if (targetSheetName && targetSheetName !== worksheetName) return;

    var startRow = e.range.getRow();
    var numRows = e.range.getNumRows();
    // Skip header row edits
    if (startRow === 1 && numRows === 1) return;
    if (startRow === 1 && numRows > 1) {
      startRow = 2;
      numRows = numRows - 1;
    }

    var lastCol = sheet.getLastColumn();
    if (lastCol < 1 || numRows < 1) return;

    var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
      return String(h || '').trim();
    });
    var idColIdx = headers.indexOf('crm_lead_id');
    var syncStatusColIdx = headers.indexOf('Sync Status');

    var rowValues = sheet.getRange(startRow, 1, numRows, lastCol).getValues();
    var changedColsStart = e.range.getColumn();
    var changedColsEnd = changedColsStart + e.range.getNumColumns() - 1;

    var changedColumnHeaders = [];
    for (var c = changedColsStart; c <= changedColsEnd; c++) {
      if (headers[c - 1]) changedColumnHeaders.push(headers[c - 1]);
    }

    var batchRows = [];
    var nowIso = new Date().toISOString();
    for (var r = 0; r < rowValues.length; r++) {
      var rowArr = rowValues[r];
      var rowObj = {};
      var hasNonEmpty = false;
      for (var k = 0; k < headers.length; k++) {
        var hdr = headers[k];
        if (!hdr) continue;
        var cellVal = rowArr[k];
        if (cellVal !== '' && cellVal !== null && cellVal !== undefined) {
          if (hdr !== 'crm_lead_id' && hdr !== 'Sync Status' && hdr !== 'Last Synced At') {
            hasNonEmpty = true;
          }
        }
        rowObj[hdr] = cellVal instanceof Date ? cellVal.toISOString() : String(cellVal === null || cellVal === undefined ? '' : cellVal);
      }
      if (!hasNonEmpty) continue;

      var existingId = idColIdx !== -1 ? String(rowArr[idColIdx] || '').trim() : '';
      var rowNumber = startRow + r;
      var changedFields = {};
      if (numRows === 1 && changedColumnHeaders.length > 0) {
        changedColumnHeaders.forEach(function (ch) {
          if (ch !== 'crm_lead_id') changedFields[ch] = rowObj[ch];
        });
      } else {
        changedFields = rowObj;
      }

      batchRows.push({
        eventId: 'gs_' + spreadsheetId.slice(0, 6) + '_' + rowNumber + '_' + Date.now() + '_' + Math.floor(Math.random() * 10000),
        rowNumber: rowNumber,
        crm_lead_id: existingId || null,
        values: rowObj,
        changedFields: changedFields,
        eventTimestamp: nowIso,
      });
    }

    if (batchRows.length === 0) return;

    dispatchBatchToHiveRift(sheet, headers, idColIdx, syncStatusColIdx, spreadsheetId, worksheetId, worksheetName, batchRows, webhookUrl, secret, props);
  } finally {
    lock.releaseLock();
  }
}

function syncSelectedRowsNow() {
  var sheet = SpreadsheetApp.getActiveSheet();
  var range = sheet.getActiveRange();
  if (!range) return;
  handleHiveRiftOnEdit({ range: range });
}

function dispatchBatchToHiveRift(sheet, headers, idColIdx, syncStatusColIdx, spreadsheetId, worksheetId, worksheetName, batchRows, webhookUrl, secret, props) {
  var payload = {
    source_system: 'google_sheets',
    spreadsheet_id: spreadsheetId,
    worksheet_id: worksheetId,
    worksheet_name: worksheetName,
    rows: batchRows,
  };

  var bodyStr = JSON.stringify(payload);
  var timestampStr = String(Math.floor(Date.now() / 1000));
  var signature = computeHmacSignature(bodyStr, timestampStr, secret);

  var res = UrlFetchApp.fetch(webhookUrl, {
    method: 'post',
    contentType: 'application/json',
    headers: {
      'X-HiveRift-Signature': signature,
      'X-HiveRift-Timestamp': timestampStr,
      'X-HiveRift-Secret': secret,
    },
    payload: bodyStr,
    muteHttpExceptions: true,
  });

  var code = res.getResponseCode();
  var json = {};
  try {
    json = JSON.parse(res.getContentText() || '{}');
  } catch (err) {}

  var results = (json.data && json.data.results) || json.results || [];
  if (!results.length) return;

  props.setProperty('HIVERIFT_INTERNAL_WRITE', '1');
  try {
    for (var i = 0; i < results.length; i++) {
      var item = results[i];
      if (!item || !item.rowNumber) continue;
      if (item.crm_lead_id && idColIdx !== -1) {
        sheet.getRange(item.rowNumber, idColIdx + 1).setValue(item.crm_lead_id);
      }
      if (syncStatusColIdx !== -1) {
        var label = item.status === 'success'
          ? 'Synced (' + new Date().toLocaleTimeString() + ')'
          : (item.status || 'Error') + ': ' + (item.message || '');
        sheet.getRange(item.rowNumber, syncStatusColIdx + 1).setValue(label);
      }
    }
  } finally {
    props.deleteProperty('HIVERIFT_INTERNAL_WRITE');
  }
}
`;
}
