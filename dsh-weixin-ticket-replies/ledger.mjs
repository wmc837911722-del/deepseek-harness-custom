import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { rustCall } from './rust-core.mjs';

function plain(row) {
  return row ? { ...row } : null;
}

// Windows chmod only changes the read-only attribute. Check inherited access
// before opening the ledger, including any SQLite journals left by a crash.
function requirePrivateWindowsLedger(directory) {
  const root = process.env.SystemRoot;
  const path = resolve(directory);
  if (!/^[a-z]:[\\/]/i.test(path) || realpathSync.native(path).toLowerCase() !== path.toLowerCase()) {
    throw new Error('Expected an unredirected Windows ledger directory');
  }
  const check = `
$ErrorActionPreference = 'Stop'
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$trusted = @($me,'S-1-5-18','S-1-5-32-544')
function Check-Private($item) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 2 }
    $acl = $item.GetAccessControl()
    if ($trusted -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value) { exit 3 }
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        $id = $rule.IdentityReference.Value
        if ($rule.AccessControlType -eq 'Allow' -and $trusted -notcontains $id -and $id -ne 'S-1-3-0') { exit 4 }
    }
}
$dir = [IO.DirectoryInfo]::new($env:DSH_LEDGER_DIR)
Check-Private $dir
foreach ($item in $dir.GetFileSystemInfos('deliveries.sqlite3*')) { Check-Private $item }
[Console]::WriteLine('OK')`;
  try {
    const system = join(root, 'System32');
    const result = execFileSync(join(system, 'WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', check], {
        cwd: root, windowsHide: true, encoding: 'utf8', timeout: 15000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { TEMP: process.env.TEMP, TMP: process.env.TMP, ProgramFiles: process.env.ProgramFiles,
          LOCALAPPDATA: process.env.LOCALAPPDATA, APPDATA: process.env.APPDATA,
          PSModulePath: join(system, 'WindowsPowerShell/v1.0/Modules'), SystemRoot: root, WINDIR: root, USERPROFILE: process.env.USERPROFILE, PATH: system, DSH_LEDGER_DIR: path },
      });
    if (result.trim() !== 'OK') throw new Error();
  } catch {
    throw new Error('Cannot verify Windows ledger privacy. Use a private DSH_HOME and Windows PowerShell.');
  }
}

function privateDatabaseFile(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) throw new Error('Invalid ticket reply ledger directory');
  if (process.platform === 'win32') requirePrivateWindowsLedger(directory);
  else chmodSync(directory, 0o700);

  const path = join(directory, 'deliveries.sqlite3');
  const prior = lstatSync(path, { throwIfNoEntry: false });
  if (prior && (!prior.isFile() || prior.nlink !== 1)) throw new Error('Invalid ticket reply ledger file');
  const file = openSync(path, constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid ticket reply ledger file');
    if (process.platform !== 'win32') fchmodSync(file, 0o600);
  } finally {
    closeSync(file);
  }
  return path;
}

export function openLedger(directory) {
  const db = new DatabaseSync(privateDatabaseFile(directory), { timeout: 3_000 });
  try {
    db.exec('BEGIN IMMEDIATE');
    const schema = rustCall('im.schema');
    db.exec(schema.create);
    if (!db.prepare('PRAGMA table_info(deliveries)').all().some((column) => column.name === 'report_key')) {
      db.exec(schema.addReportKey);
    }
    db.exec(schema.uniqueReport);
    db.exec('COMMIT');
    return ledgerMethods(db, schema.queries);
  } catch (error) {
    db.close();
    throw error;
  }
}

function ledgerMethods(db, queries) {
  const sql = Object.fromEntries(Object.entries(queries).map(([name, query]) => [name, db.prepare(query)]));
  const oldestInput = () => rustCall('im.oldestInput', { now: Date.now() });
  sql.prune.run(oldestInput());
  const validLookup = (sessionId, rpcId, botId, toUserId) =>
    rustCall('im.lookup', { sessionId, rpcId, botId, toUserId });

  return {
    admitInput({ sessionId, rpcId, botId, sender }, messageId, hash) {
      // Only keep transient proofs for messages still awaiting a turn. No input text is stored.
      sql.prune.run(oldestInput());
      sql.admit.run(sessionId, rpcId, messageId, botId, sender, hash, Date.now());
    },
    peekOrigin(sessionId, rpcId, messageId, hash) {
      return plain(sql.peekOrigin.get(sessionId, rpcId, messageId, hash, oldestInput()));
    },
    admittedOrigin(sessionId, rpcId, messageId, hash) {
      return plain(sql.consumeOrigin.get(sessionId, rpcId, messageId, hash, oldestInput()));
    },
    prepareDispatch(route) {
      const key = randomUUID();
      sql.prepare.run(route.ticketId, key, JSON.stringify(route), Date.now());
      return key;
    },
    awaitingDispatches() {
      return sql.awaiting.all().map(row => row.ticket_id);
    },
    getPreparation(ticketId) {
      const row = sql.preparation.get(ticketId);
      return row ? { ...JSON.parse(row.route), dispatchKey: row.dispatch_key, preparedAt: row.prepared_at, review: Boolean(row.review) } : null;
    },
    reviewDispatch(ticketId) {
      sql.review.run(ticketId);
    },
    bindTicket(route) {
      const { ticketId, sessionId, botId, toUserId, boundAt } = route;
      if (typeof ticketId !== 'string') return false;
      db.exec('BEGIN IMMEDIATE');
      try {
        const staged = sql.preparation.get(ticketId);
        const existing = sql.readBinding.get(ticketId);
        const decision = rustCall('im.binding', { route, staged, existing });
        if (!decision) {
          db.exec('ROLLBACK');
          return false;
        }
        if (!existing) sql.insertBinding.run(ticketId, sessionId, botId, toUserId, boundAt);
        if (decision.receipt) {
          const { messageId, assignee, rpcIds } = decision.receipt;
          sql.insertDone.run(messageId, boundAt, 'dispatch', ticketId, boundAt);
          sql.insertReceipt.run(ticketId, messageId, assignee);
          for (const rpc of rpcIds) sql.insertInput.run(ticketId, rpc);
        }
        db.exec('COMMIT');
        return true;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    hasDispatch(sessionId, rpcId, botId, toUserId) {
      return validLookup(sessionId, rpcId, botId, toUserId) && !!sql.dispatchNames.get(sessionId, rpcId, botId, toUserId);
    },
    dispatchRecipients(sessionId, rpcId, botId, toUserId) {
      return validLookup(sessionId, rpcId, botId, toUserId)
        ? sql.dispatchNames.all(sessionId, rpcId, botId, toUserId).map(row => row.assignee) : [];
    },
    dispatchAssignee(ticketId) {
      return sql.dispatchForTicket.get(ticketId)?.assignee;
    },
    dispatchRpcs(ticketId) {
      return sql.rpcIdsForTicket.all(ticketId).map(row => row.rpc_id);
    },
    pendingDispatches() {
      return sql.pendingDispatches.all().map(plain);
    },
    getBinding(ticketId) {
      return plain(sql.readBinding.get(ticketId));
    },
    listBindings() {
      return sql.readBindings.all().map(plain);
    },
    recordDone({ ticketId, messageId, reportedAt, reportKey = null }) {
      if (!rustCall('im.report', { ticketId, messageId, reportedAt, reportKey })) return false;
      if (sql.insertDone.run(messageId, reportedAt, reportKey, ticketId, reportedAt).changes === 1) return true;
      if (reportKey !== null) sql.attachReportKey.run(reportKey, messageId, ticketId, reportedAt);
      return false;
    },
    listPending(limit = 100) {
      if (!Number.isSafeInteger(limit) || limit <= 0) return [];
      return sql.pending.all(limit).map(plain);
    },
    claim(messageId, summaryTickets = []) {
      const row = sql.claimPending.get(randomUUID(), messageId, JSON.stringify(summaryTickets));
      if (!row) return null;
      const { sessionId, botId, toUserId } = sql.readBinding.get(row.ticketId);
      return { ...row, sessionId, botId, toUserId };
    },
    markSent(messageId, claimToken) {
      return sql.complete.run(messageId, claimToken).changes === 1;
    },
    markUncertain(messageId, claimToken) {
      return sql.quarantine.run(messageId, claimToken).changes === 1;
    },
    releaseUnsent(messageId, claimToken) {
      return sql.release.run(messageId, claimToken).changes === 1;
    },
    recoverInterrupted() {
      return sql.recover.run().changes;
    },
    getDelivery(messageId) {
      return plain(sql.readDelivery.get(messageId));
    },
    close() {
      db.close();
    },
  };
}
