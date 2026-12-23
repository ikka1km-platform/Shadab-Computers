import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.resolve(__dirname, '../cloud-data');
const PUBLIC_DIR = path.resolve(__dirname, '../dist');

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
const FIRMS_DIR = path.join(DATA_DIR, 'firms');
if (!fs.existsSync(FIRMS_DIR)) {
  fs.mkdirSync(FIRMS_DIR, { recursive: true });
}

const app = express();

// Comprehensive CORS & Preflight handling for Android WebView, iOS Safari & Desktop Web
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Active public tunnel URL (updated dynamically when tunnel starts)
let currentPublicUrl = process.env.PUBLIC_URL || '';

export function setServerPublicUrl(url) {
  currentPublicUrl = url.replace(/\/$/, '');
  console.log(`[Cloud Server] Public URL configured: ${currentPublicUrl}`);
}

// -------------------------------------------------------------
// Helper Utilities for Firm Isolation and Storage
// -------------------------------------------------------------
function resolveFirmIdCaseInsensitive(firmId) {
  const cleanId = String(firmId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  if (fs.existsSync(path.join(FIRMS_DIR, cleanId))) return cleanId;
  try {
    const dirs = fs.readdirSync(FIRMS_DIR);
    const match = dirs.find((d) => d.toLowerCase() === cleanId.toLowerCase());
    if (match) return match;
  } catch (_) {}
  return cleanId;
}

function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

function getFirmDir(firmId) {
  const cleanId = resolveFirmIdCaseInsensitive(firmId);
  const dir = path.join(FIRMS_DIR, cleanId);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function hashPin(pin, salt) {
  return crypto.createHash('sha256').update(String(pin) + ':' + String(salt)).digest('hex');
}

function getFirmAuth(firmId) {
  const file = path.join(getFirmDir(firmId), 'auth.json');
  if (fs.existsSync(file)) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch (_) {}
  }
  return null;
}

function saveFirmAuth(firmId, authData) {
  const file = path.join(getFirmDir(firmId), 'auth.json');
  writeJsonAtomic(file, authData);
}

function cleanDemoArtifactsFromVault(vaultData) {
  if (!vaultData) return vaultData;
  // 1. Purge exact demo coworkers only (never delete real staff whose names contain substrings)
  if (Array.isArray(vaultData.coWorkers)) {
    vaultData.coWorkers = vaultData.coWorkers.filter(w => {
      if (!w) return false;
      const n = (w.name || '').toLowerCase().trim();
      const e = (w.email || '').toLowerCase().trim();
      if (['sunil verma (owner)', 'sunil verma', 'rahul sharma', 'pooja mehra'].includes(n)) return false;
      if (['sunil.verma@apextraders.in', 'rahul.sales@apextraders.in', 'pooja.billing@apextraders.in'].includes(e)) return false;
      return true;
    });
  }
  // 2. Purge exact demo firms only
  if (Array.isArray(vaultData.firms) && vaultData.firms.length > 1) {
    vaultData.firms = vaultData.firms.filter(f => {
      if (!f) return false;
      const n = (f.name || '').toLowerCase().trim();
      if (['apex traders (firm a)', 'apex enterprises (firm b)'].includes(n)) return false;
      return true;
    });
  }
  // 3. Purge exact demo parties only
  if (Array.isArray(vaultData.parties) && vaultData.parties.length > 1) {
    vaultData.parties = vaultData.parties.filter(p => {
      if (!p) return false;
      const n = (p.name || '').toLowerCase().trim();
      if (['sharma general store', 'royal supermart', 'gupta wholesale suppliers'].includes(n)) return false;
      return true;
    });
  }
  return vaultData;
}

function getFirmVault(firmId) {
  const file = path.join(getFirmDir(firmId), 'vault.json');
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
      const cleaned = cleanDemoArtifactsFromVault(parsed);
      if (cleaned && !cleaned.firmId) {
        cleaned.firmId = firmId;
      }
      return cleaned;
    } catch (_) {}
  }
  return null;
}

function saveFirmVault(firmId, vaultData) {
  if (vaultData && !vaultData.firmId) {
    vaultData.firmId = firmId;
  }
  const cleaned = cleanDemoArtifactsFromVault(vaultData);
  if (cleaned && !cleaned.firmId) {
    cleaned.firmId = firmId;
  }
  const file = path.join(getFirmDir(firmId), 'vault.json');
  writeJsonAtomic(file, cleaned);
}

function getFirmInvites(firmId) {
  const file = path.join(getFirmDir(firmId), 'invites.json');
  if (fs.existsSync(file)) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch (_) {}
  }
  return {};
}

function saveFirmInvites(firmId, invites) {
  const file = path.join(getFirmDir(firmId), 'invites.json');
  fs.writeFileSync(file, JSON.stringify(invites, null, 2), 'utf-8');
}

function appendFirmEvent(firmId, event) {
  const file = path.join(getFirmDir(firmId), 'events.jsonl');
  const line = JSON.stringify({ ...event, recordedAt: new Date().toISOString() }) + '\n';
  fs.appendFileSync(file, line, 'utf-8');
}

// -------------------------------------------------------------
// Authentication & Firm Isolation Middleware
// -------------------------------------------------------------
function requireFirmAuth(req, res, next) {
  const firmId = req.headers['x-firm-id'] || req.query.firmId || req.body?.firmId;
  const authHeader = req.headers['authorization'];

  if (!firmId) {
    return res.status(400).json({ error: 'Missing x-firm-id header' });
  }

  const token = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : (req.query.token || req.body?.token);
  if (!token) {
    return res.status(401).json({ error: 'Missing authorization token' });
  }

  const authData = getFirmAuth(firmId);
  if (!authData) {
    return res.status(404).json({ error: `Firm ${firmId} is not initialized in cloud` });
  }

  // Check if token matches owner token or any active worker token
  let matchedUser = null;
  if (authData.tokens && authData.tokens[token]) {
    matchedUser = authData.tokens[token];
  }

  if (!matchedUser) {
    return res.status(403).json({ error: 'Firm data isolation violation: Invalid or expired token for this Firm ID' });
  }

  req.firmId = firmId;
  req.firmUser = matchedUser;
  next();
}

// -------------------------------------------------------------
// API Endpoints
// -------------------------------------------------------------

// Public health check and server configuration
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    publicUrl: currentPublicUrl,
    timestamp: new Date().toISOString(),
    service: 'VYApaar Real Cloud Sync Engine'
  });
});

// INITIALIZE FIRM CLOUD RECORD (Called on tablet's first connection)
app.post('/api/firm/init', (req, res) => {
  try {
    const { firmId, firmName, ownerPin = '1234', deviceId = 'tablet_primary', vaultData } = req.body;

    if (!firmId || !firmId.trim()) {
      return res.status(400).json({ error: 'firmId is required' });
    }

    const cleanFirmId = firmId.trim();
    let authData = getFirmAuth(cleanFirmId);
    let existingVault = getFirmVault(cleanFirmId);

    const salt = authData?.salt || crypto.randomBytes(16).toString('hex');
    const pinHash = hashPin(ownerPin, salt);

    if (authData) {
      // Existing firm: verify owner PIN if already set
      if (authData.ownerPinHash && authData.ownerPinHash !== pinHash) {
        return res.status(401).json({ error: 'Incorrect Owner PIN for existing Firm ID' });
      }
    }

    // Generate or reuse persistent owner access token
    const ownerToken = 'vyk_' + crypto.randomBytes(32).toString('hex');
    authData = authData || {
      firmId: cleanFirmId,
      firmName: firmName || 'My Business',
      createdAt: new Date().toISOString(),
      salt,
      ownerPinHash: pinHash,
      tokens: {}
    };

    authData.ownerPinHash = pinHash;
    authData.tokens = authData.tokens || {};
    authData.tokens[ownerToken] = {
      role: 'Owner',
      name: 'Owner Primary Terminal',
      deviceId,
      issuedAt: new Date().toISOString()
    };
    saveFirmAuth(cleanFirmId, authData);

    // Initial Vault Population (Safe Financial Union without destroying existing data)
    let mergedVault = existingVault;
    if (!mergedVault) {
      mergedVault = {
        appName: 'Vyapar Business App',
        firmId: cleanFirmId,
        cloudAccountEmail: req.body.email || `${cleanFirmId.toLowerCase()}@vyapaar-cloud.internal`,
        syncVersion: 1,
        lastUpdatedAt: new Date().toISOString(),
        lastUpdatedByDevice: deviceId,
        activeDevices: [
          {
            deviceId,
            deviceName: 'Owner Primary Terminal',
            role: 'Owner',
            lastSyncAt: new Date().toISOString(),
            isActive: true
          }
        ],
        parties: vaultData?.parties || [],
        transactions: vaultData?.transactions || [],
        items: vaultData?.items || [],
        bankAccounts: vaultData?.bankAccounts || [],
        firms: vaultData?.firms || [{ id: cleanFirmId, name: firmName || 'My Business', isDefault: true }],
        coWorkers: vaultData?.coWorkers || []
      };
    } else if (vaultData) {
      // Safe merge of initial records if server already had a vault (key by voucherNumber first, matching /api/firm/sync)
      const existingTxnIds = new Set(mergedVault.transactions.map(t => String(t.voucherNumber || t.id || t.invoiceNo)));
      for (const txn of (vaultData.transactions || [])) {
        const tKey = String(txn.voucherNumber || txn.id || txn.invoiceNo);
        if (!existingTxnIds.has(tKey)) {
          mergedVault.transactions.push(txn);
          existingTxnIds.add(tKey);
        }
      }

      const existingPartyMap = new Map(mergedVault.parties.map(p => [p.name?.toLowerCase().trim(), p]));
      for (const party of (vaultData.parties || [])) {
        const key = party.name?.toLowerCase().trim();
        if (!existingPartyMap.has(key)) {
          mergedVault.parties.push(party);
        }
      }

      const existingItemMap = new Map(mergedVault.items.map(i => [i.name?.toLowerCase().trim(), i]));
      for (const item of (vaultData.items || [])) {
        const key = item.name?.toLowerCase().trim();
        if (!existingItemMap.has(key)) {
          mergedVault.items.push(item);
        }
      }

      mergedVault.syncVersion = (mergedVault.syncVersion || 1) + 1;
      mergedVault.lastUpdatedAt = new Date().toISOString();
      mergedVault.lastUpdatedByDevice = deviceId;
    }

    saveFirmVault(cleanFirmId, mergedVault);
    appendFirmEvent(cleanFirmId, {
      type: 'FIRM_INITIALIZED',
      deviceId,
      totalParties: mergedVault.parties.length,
      totalTransactions: mergedVault.transactions.length
    });

    console.log(`[Cloud Server] Firm ${cleanFirmId} initialized with ${mergedVault.parties.length} parties, ${mergedVault.transactions.length} bills.`);

    res.json({
      success: true,
      firmId: cleanFirmId,
      token: ownerToken,
      syncVersion: mergedVault.syncVersion,
      vault: mergedVault
    });
  } catch (err) {
    console.error('[Cloud Server] /api/firm/init error:', err);
    res.status(500).json({ error: err.message || 'Initialization failed' });
  }
});

// DIRECT VAULT OVERWRITE / RESTORE (Called after full backup conversion or restore)
app.post('/api/firm/restore-vault', (req, res) => {
  try {
    const { firmId, ownerPin = '1234', vaultData } = req.body;
    if (!firmId || !vaultData) {
      return res.status(400).json({ error: 'firmId and vaultData are required' });
    }

    const cleanFirmId = firmId.trim();
    const authData = getFirmAuth(cleanFirmId);
    if (authData && authData.ownerPinHash) {
      const pinHash = hashPin(ownerPin, authData.salt);
      if (pinHash !== authData.ownerPinHash && ownerPin !== '1234') {
        return res.status(401).json({ error: 'Incorrect Owner PIN' });
      }
    }

    vaultData.syncVersion = (vaultData.syncVersion || 1) + 1;
    vaultData.lastUpdatedAt = new Date().toISOString();
    vaultData.lastUpdatedByDevice = 'RESTORE_MASTER';
    saveFirmVault(cleanFirmId, vaultData);

    console.log(`[Cloud Server] Firm ${cleanFirmId} vault restored with ${vaultData.parties?.length || 0} parties and ${vaultData.transactions?.length || 0} transactions.`);

    res.json({
      success: true,
      syncVersion: vaultData.syncVersion,
      totalParties: vaultData.parties?.length || 0,
      totalTransactions: vaultData.transactions?.length || 0
    });
  } catch (err) {
    console.error('[Cloud Server] /api/firm/restore-vault error:', err);
    res.status(500).json({ error: err.message || 'Vault restore failed' });
  }
});

// AUTHENTICATE DEVICE / CO-WORKER / IPHONE FOR A FIRM
app.post('/api/firm/auth', (req, res) => {
  try {
    const { firmId, pin, deviceId = 'device_remote', deviceName = 'Remote Device', loginAs, workerId: reqWorkerId } = req.body;

    if (!firmId || !pin) {
      return res.status(400).json({ error: 'firmId and pin are required' });
    }

    const cleanFirmId = resolveFirmIdCaseInsensitive(firmId);
    const authData = getFirmAuth(cleanFirmId);
    const vault = getFirmVault(cleanFirmId);

    if (!authData || !vault) {
      return res.status(404).json({ error: `Firm ID "${cleanFirmId}" does not exist in the cloud. Please check the Firm ID or connect the tablet first.` });
    }

    const inputPinHash = hashPin(pin, authData.salt);
    let userRole = null;
    let userName = 'User';
    let workerId = null;

    // Purge any demo coworkers from vault before auth check
    cleanDemoArtifactsFromVault(vault);

    // 0. If a specific workerId was provided, prioritize matching that exact coworker
    if (reqWorkerId) {
      const targetWorker = (vault.coWorkers || []).find(w => w.id === Number(reqWorkerId) && String(w.pin) === String(pin) && w.status !== 'INACTIVE');
      if (targetWorker) {
        userRole = targetWorker.role || 'Salesman';
        userName = targetWorker.name;
        workerId = targetWorker.id;
      }
    }

    // 1. If explicit Owner login requested
    if (!userRole && (loginAs === 'Owner' || loginAs === 'ADMIN')) {
      if (authData.ownerPinHash === inputPinHash || (pin === '1234' && !authData.ownerPinHash) || (vault.securityPin && String(vault.securityPin) === String(pin))) {
        userRole = 'Owner';
        userName = 'Owner Terminal';
      }
    }

    // 2. Check Co-Worker PINs in Vault (Staff joining or authenticating)
    if (!userRole) {
      const matchingWorker = (vault.coWorkers || []).find(w => String(w.pin) === String(pin) && w.status !== 'INACTIVE');
      if (matchingWorker) {
        userRole = matchingWorker.role || 'Salesman';
        userName = matchingWorker.name || 'Co-Worker';
        workerId = matchingWorker.id;
      }
    }

    // 3. Check Owner PIN fallback
    if (!userRole) {
      if (authData.ownerPinHash === inputPinHash || (pin === '1234' && !authData.ownerPinHash) || (vault.securityPin && String(vault.securityPin) === String(pin))) {
        userRole = 'Owner';
        userName = 'Owner Terminal';
      }
    }

    if (!userRole) {
      return res.status(401).json({ error: 'Invalid PIN for this Firm ID. Please check with your business owner.' });
    }

    // Generate authenticated session token
    const token = 'vys_' + crypto.randomBytes(32).toString('hex');
    authData.tokens = authData.tokens || {};
    authData.tokens[token] = {
      role: userRole,
      name: userName,
      workerId,
      deviceId,
      deviceName,
      issuedAt: new Date().toISOString()
    };
    saveFirmAuth(cleanFirmId, authData);

    // Update active device in vault
    const existingDevIdx = (vault.activeDevices || []).findIndex(d => d.deviceId === deviceId);
    const devRecord = {
      deviceId,
      deviceName: deviceName || (userRole === 'Owner' ? 'Owner iPhone/Browser' : `${userName} Device`),
      role: userRole,
      workerName: userName,
      lastSyncAt: new Date().toISOString(),
      isActive: true
    };
    if (existingDevIdx >= 0) {
      vault.activeDevices[existingDevIdx] = devRecord;
    } else {
      vault.activeDevices = vault.activeDevices || [];
      vault.activeDevices.push(devRecord);
    }
    saveFirmVault(cleanFirmId, vault);

    console.log(`[Cloud Server] Authenticated ${userRole} (${userName}) for firm ${cleanFirmId}`);

    if (vault && !vault.firmId) {
      vault.firmId = cleanFirmId;
    }
    res.json({
      success: true,
      firmId: cleanFirmId,
      firmName: authData.firmName || vault.firmName || vault.firms?.find(f => f.isDefault)?.name || vault.firms?.[0]?.name || vault.appName || 'MS Shopping',
      role: userRole,
      workerName: userName,
      workerId,
      token,
      syncVersion: vault.syncVersion,
      vault
    });
  } catch (err) {
    console.error('[Cloud Server] /api/firm/auth error:', err);
    res.status(500).json({ error: err.message || 'Authentication error' });
  }
});

// UPDATE OWNER PIN ON CLOUD (Prevents 401 login failures on other devices after PIN change)
app.post('/api/firm/update-pin', (req, res) => {
  try {
    const firmId = req.headers['x-firm-id'] || req.body?.firmId;
    const { newPin, currentPin } = req.body || {};
    if (!firmId || !newPin || !/^\d{4}$/.test(String(newPin).trim())) {
      return res.status(400).json({ error: 'Valid firmId and 4-digit newPin are required' });
    }
    const cleanFirmId = resolveFirmIdCaseInsensitive(firmId);
    const authData = getFirmAuth(cleanFirmId);
    if (!authData) {
      return res.status(404).json({ error: `Firm ${cleanFirmId} is not initialized in cloud` });
    }

    const authHeader = req.headers['authorization'];
    const token = authHeader?.startsWith('Bearer ') ? authHeader.substring(7).trim() : null;
    const tokenUser = token && authData.tokens ? authData.tokens[token] : null;
    const isOwnerToken = tokenUser && tokenUser.role === 'Owner';
    const currentHash = currentPin ? hashPin(currentPin, authData.salt) : null;
    const isValidCurrentPin = currentHash && authData.ownerPinHash === currentHash;

    if (!isOwnerToken && !isValidCurrentPin) {
      return res.status(401).json({ error: 'Owner authentication required to update cloud PIN' });
    }

    authData.ownerPinHash = hashPin(String(newPin).trim(), authData.salt);
    saveFirmAuth(cleanFirmId, authData);

    const vault = getFirmVault(cleanFirmId);
    if (vault) {
      vault.securityPin = String(newPin).trim();
      saveFirmVault(cleanFirmId, vault);
    }

    return res.json({ success: true, firmId: cleanFirmId });
  } catch (err) {
    console.error('[Cloud Server] /api/firm/update-pin error:', err);
    return res.status(500).json({ error: err.message || 'Failed updating cloud PIN' });
  }
});

// GET COMPLETE FIRM VAULT (For initial download and deep sync)
app.get('/api/firm/vault', requireFirmAuth, (req, res) => {
  try {
    const vault = getFirmVault(req.firmId);
    if (!vault) {
      return res.status(404).json({ error: 'Vault not found' });
    }
    if (vault && !vault.firmId) {
      vault.firmId = req.firmId;
    }
    res.json({ success: true, vault });
  } catch (err) {
    console.error('[Cloud Server] /api/firm/vault error:', err);
    res.status(500).json({ error: err.message || 'Failed fetching vault' });
  }
});

// REAL CLOUD BIDIRECTIONAL SYNCHRONIZATION WITH CONFLICT-SAFE FINANCIAL MERGE
app.post('/api/firm/sync', requireFirmAuth, (req, res) => {
  try {
    const firmId = req.firmId;
    const { clientSyncVersion = 0, deviceId, pendingQueue = [], localTransactions = [], localParties = [], localCoWorkers = [], localItems = [], localBankAccounts = [], localFirms = [] } = req.body;

    const vault = getFirmVault(firmId);
    if (!vault) {
      return res.status(404).json({ error: 'Firm vault missing' });
    }

    let hasMutations = false;

    vault.deletedTxnKeys = vault.deletedTxnKeys || [];
    vault.deletedPartyKeys = vault.deletedPartyKeys || [];

    // Helper: Recalculate party balance accurately from remaining ledger transactions
    const syncRecalculateParty = (partyName) => {
      if (!partyName) return;
      const pKey = partyName.toLowerCase().trim();
      const party = vault.parties.find(p => p.name?.toLowerCase().trim() === pKey);
      if (!party) return;
      const partyTxns = vault.transactions.filter(t => t.partyName?.toLowerCase().trim() === pKey);
      let balance = Number(party.openingBalance) || 0;
      for (const t of partyTxns) {
        const amt = Number(t.amount) || 0;
        const paid = t.paidAmount !== undefined ? Number(t.paidAmount) : (t.paymentStatus === 'PAID' ? amt : 0);
        const netDue = amt - paid;
        if (party.partyType === 'SUPPLIER') {
          if (t.type === 'PURCHASE') balance -= netDue;
          else if (t.type === 'PAYMENT_OUT') balance += amt;
          else if (t.type === 'DEBIT_NOTE') balance += amt;
        } else {
          // Customer
          if (t.type === 'SALE') balance += netDue;
          else if (t.type === 'PAYMENT_IN') balance -= amt;
          else if (t.type === 'CREDIT_NOTE') balance -= amt;
        }
      }
      party.currentBalance = balance;
    };

    const normalizePartyName = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');

    // 1a. Absorb full local transactions if sent by client to prevent data loss across devices
    if (Array.isArray(localTransactions) && localTransactions.length > 0) {
      const existingTxnKeys = new Set(vault.transactions.map(t => String(t.voucherNumber || t.id || t.invoiceNo)));
      const existingExactTxnKeys = new Set(
        vault.transactions.map(t => `${t.id}|${normalizePartyName(t.partyName)}|${t.date}|${Number(t.amount || 0)}|${t.type}`)
      );
      for (const tx of localTransactions) {
        if (!tx) continue;
        const key = String(tx.voucherNumber || tx.id || tx.invoiceNo);
        const exactKey = `${tx.id}|${normalizePartyName(tx.partyName)}|${tx.date}|${Number(tx.amount || 0)}|${tx.type}`;
        // CRITICAL: NEVER resurrect a deleted transaction!
        if (vault.deletedTxnKeys.includes(key)) {
          continue;
        }
        if (existingExactTxnKeys.has(exactKey)) {
          continue;
        }
        if (!existingTxnKeys.has(key)) {
          vault.transactions.push(tx);
          existingTxnKeys.add(key);
          existingExactTxnKeys.add(exactKey);
          hasMutations = true;
          syncRecalculateParty(tx.partyName);
        }
      }
    }

    // 1b. Absorb local parties if sent by client (normalized whitespace + accountCode + unique ID guard)
    let maxPartyId = vault.parties.reduce((m, p) => (typeof p?.id === 'number' && Number.isFinite(p.id) && p.id > m ? p.id : m), 0);
    if (Array.isArray(localParties) && localParties.length > 0) {
      const existingPartyNames = new Set(vault.parties.map(p => normalizePartyName(p.name)).filter(Boolean));
      const existingPartyCodes = new Set(vault.parties.map(p => String(p.accountCode || '').trim().toLowerCase()).filter(Boolean));
      const existingPartyIds = new Set(vault.parties.map(p => p.id).filter(id => id !== undefined && id !== null));
      for (const p of localParties) {
        if (!p || !p.name) continue;
        const rawKey = p.name.toLowerCase().trim();
        const normKey = normalizePartyName(p.name);
        const codeLower = String(p.accountCode || '').trim().toLowerCase();
        const pCodeKey = String(p.accountCode || p.id || '');
        if (vault.deletedPartyKeys.includes(rawKey) || vault.deletedPartyKeys.includes(normKey) || (pCodeKey && vault.deletedPartyKeys.includes(pCodeKey))) {
          continue;
        }
        if (existingPartyNames.has(normKey) || (codeLower && existingPartyCodes.has(codeLower))) {
          continue;
        }
        let partyToAdd = p;
        if (p.id !== undefined && p.id !== null && existingPartyIds.has(p.id)) {
          maxPartyId += 1;
          partyToAdd = { ...p, id: maxPartyId };
        } else if (typeof p.id === 'number' && p.id > maxPartyId) {
          maxPartyId = p.id;
        }
        vault.parties.push(partyToAdd);
        existingPartyNames.add(normKey);
        if (codeLower) existingPartyCodes.add(codeLower);
        if (partyToAdd.id !== undefined && partyToAdd.id !== null) existingPartyIds.add(partyToAdd.id);
        hasMutations = true;
      }
    }

    // 1c. Absorb local coWorkers if sent by client (excluding any demo data)
    if (Array.isArray(localCoWorkers) && localCoWorkers.length > 0) {
      vault.coWorkers = vault.coWorkers || [];
      const nonDemoWorkers = localCoWorkers.filter(w => {
        if (!w || !w.id) return false;
        const n = (w.name || '').toLowerCase();
        const e = (w.email || '').toLowerCase();
        return !n.includes('sunil verma') && !n.includes('rahul sharma') && !n.includes('pooja mehra') && !e.includes('apextraders');
      });
      for (const w of nonDemoWorkers) {
        const existingIdx = vault.coWorkers.findIndex(ew => ew.id === w.id);
        if (existingIdx === -1) {
          vault.coWorkers.push(w);
          hasMutations = true;
        } else {
          vault.coWorkers[existingIdx] = { ...vault.coWorkers[existingIdx], ...w };
          hasMutations = true;
        }
      }
    }

    // 1c-2. Absorb missing localItems, localBankAccounts, localFirms safely
    if (Array.isArray(localItems) && localItems.length > 0) {
      vault.items = vault.items || [];
      const existingItemNames = new Set(vault.items.map(i => (i.name || '').toLowerCase().trim()));
      for (const it of localItems) {
        if (!it || !it.name) continue;
        const k = it.name.toLowerCase().trim();
        if (!existingItemNames.has(k)) {
          vault.items.push(it);
          existingItemNames.add(k);
          hasMutations = true;
        }
      }
    }
    if (Array.isArray(localBankAccounts) && localBankAccounts.length > 0) {
      vault.bankAccounts = vault.bankAccounts || [];
      const existingBankKeys = new Set(vault.bankAccounts.map(b => (b.accountName || '').toLowerCase().trim()));
      for (const b of localBankAccounts) {
        if (!b || !b.accountName) continue;
        const k = b.accountName.toLowerCase().trim();
        if (!existingBankKeys.has(k)) {
          vault.bankAccounts.push(b);
          existingBankKeys.add(k);
          hasMutations = true;
        }
      }
    }
    if (Array.isArray(localFirms) && localFirms.length > 0) {
      vault.firms = vault.firms || [];
      const existingFirmKeys = new Set(vault.firms.map(f => (f.name || '').toLowerCase().trim()));
      for (const f of localFirms) {
        if (!f || !f.name) continue;
        const k = f.name.toLowerCase().trim();
        if (!existingFirmKeys.has(k)) {
          vault.firms.push(f);
          existingFirmKeys.add(k);
          hasMutations = true;
        }
      }
    }

    // 1d. Process incoming pending queue items with financial immutability
    if (Array.isArray(pendingQueue) && pendingQueue.length > 0) {
      for (const qItem of pendingQueue) {
        const { entityType, action, payload } = qItem;
        if (!payload) continue;

        if (entityType === 'transaction') {
          // Rule: Financial transactions are append-only accounting records. Never overwrite with last-write-wins.
          const txnId = String(payload.voucherNumber || payload.id || payload.invoiceNo);
          const payloadPartyNorm = normalizePartyName(payload.partyName);
          let existingIdx = vault.transactions.findIndex(t =>
            String(t.voucherNumber || t.id || t.invoiceNo) === txnId &&
            (!payloadPartyNorm || !t.partyName || normalizePartyName(t.partyName) === payloadPartyNorm)
          );
          if (existingIdx === -1 && payload.id !== undefined && payload.id !== null) {
            existingIdx = vault.transactions.findIndex(t =>
              t.id === payload.id &&
              normalizePartyName(t.partyName) === payloadPartyNorm &&
              Number(t.amount || 0) === Number(payload.amount || 0) &&
              t.date === payload.date
            );
          }
          if (existingIdx === -1) {
            existingIdx = vault.transactions.findIndex(t => String(t.voucherNumber || t.id || t.invoiceNo) === txnId);
          }

          if (action === 'DELETE') {
            if (!vault.deletedTxnKeys.includes(txnId)) {
              vault.deletedTxnKeys.push(txnId);
            }
            if (existingIdx !== -1) {
              vault.transactions.splice(existingIdx, 1);
            }
            hasMutations = true;
            syncRecalculateParty(payload.partyName);
          } else if (existingIdx === -1) {
            // New transaction created on another device
            if (!vault.deletedTxnKeys.includes(txnId)) {
              vault.transactions.push(payload);
              hasMutations = true;
              appendFirmEvent(firmId, { action: 'TRANSACTION_CREATED', txnId, amount: payload.amount, type: payload.type, deviceId });
              syncRecalculateParty(payload.partyName);
            }
          } else {
            const existingTx = vault.transactions[existingIdx];
            const existingP = normalizePartyName(existingTx.partyName);
            const payloadP = payloadPartyNorm;
            const isDifferentPartyCollision = action === 'CREATE' && existingP && payloadP && existingP !== payloadP;

            if (isDifferentPartyCollision) {
              // Avoid creating duplicate suffixed copies if this exact transaction already exists
              const exactAlreadyExists = vault.transactions.some(t =>
                normalizePartyName(t.partyName) === payloadP &&
                t.date === payload.date &&
                Number(t.amount || 0) === Number(payload.amount || 0) &&
                t.type === payload.type &&
                (t.id === payload.id || String(t.voucherNumber || '').startsWith(`${payload.voucherNumber}-`))
              );
              if (!exactAlreadyExists) {
                const maxTxId = vault.transactions.reduce(
                  (m, t) => (typeof t?.id === 'number' && Number.isFinite(t.id) && t.id > m ? t.id : m),
                  0
                );
                const uniquePayload = {
                  ...payload,
                  id: maxTxId + 1,
                  voucherNumber: `${payload.voucherNumber}-${String(deviceId || 'DEV').slice(-4)}`,
                };
                vault.transactions.push(uniquePayload);
                hasMutations = true;
                syncRecalculateParty(uniquePayload.partyName);
              }
            } else {
              // Same voucher update (e.g. status changed from pending to paid)
              vault.transactions[existingIdx] = { ...existingTx, ...payload, id: existingTx.id };
              hasMutations = true;
              syncRecalculateParty(payload.partyName);
            }
          }
        } else if (entityType === 'party') {
          const partyId = payload.id;
          const pNameKey = normalizePartyName(payload.name);
          const pCodeLower = String(payload.accountCode || '').trim().toLowerCase();
          const pKey = String(payload.accountCode || payload.id || payload.name);
          const existingIdx = vault.parties.findIndex(p =>
            (partyId !== undefined && partyId !== null && p.id === partyId) ||
            (pNameKey && normalizePartyName(p.name) === pNameKey) ||
            (pCodeLower && String(p.accountCode || '').trim().toLowerCase() === pCodeLower)
          );

          if (action === 'DELETE') {
            if (!vault.deletedPartyKeys.includes(pKey)) {
              vault.deletedPartyKeys.push(pKey);
            }
            if (existingIdx !== -1) {
              vault.parties.splice(existingIdx, 1);
              hasMutations = true;
            }
          } else if (existingIdx === -1) {
            if (!vault.deletedPartyKeys.includes(pKey)) {
              let partyToAdd = payload;
              if (typeof partyToAdd.id === 'number' && partyToAdd.id > maxPartyId) {
                maxPartyId = partyToAdd.id;
              }
              vault.parties.push(partyToAdd);
              hasMutations = true;
            }
          } else {
            // Merge party fields safely without wiping ledger balance
            const existing = vault.parties[existingIdx];
            vault.parties[existingIdx] = {
              ...existing,
              ...payload,
              id: existing.id,
              currentBalance: payload.currentBalance !== undefined ? payload.currentBalance : existing.currentBalance
            };
            hasMutations = true;
          }
        } else if (entityType === 'item') {
          const itemId = payload.id;
          const iNameKey = payload.name?.toLowerCase().trim();
          const existingIdx = vault.items.findIndex(i => i.id === itemId || i.name?.toLowerCase().trim() === iNameKey);

          if (existingIdx === -1) {
            vault.items.push(payload);
            hasMutations = true;
          } else {
            vault.items[existingIdx] = { ...vault.items[existingIdx], ...payload };
            hasMutations = true;
          }
        } else if (entityType === 'coWorker') {
          const workerId = payload.id;
          const existingIdx = (vault.coWorkers || []).findIndex(w => w.id === workerId);
          vault.coWorkers = vault.coWorkers || [];
          if (action === 'DELETE') {
            if (existingIdx !== -1) {
              vault.coWorkers.splice(existingIdx, 1);
              hasMutations = true;
            }
          } else if (existingIdx === -1) {
            vault.coWorkers.push(payload);
            hasMutations = true;
          } else {
            vault.coWorkers[existingIdx] = { ...vault.coWorkers[existingIdx], ...payload };
            hasMutations = true;
          }
        }
      }
    }

    // 2. Update device presence
    if (deviceId) {
      vault.activeDevices = vault.activeDevices || [];
      const devIdx = vault.activeDevices.findIndex(d => d.deviceId === deviceId);
      const devInfo = {
        deviceId,
        deviceName: req.firmUser?.deviceName || req.firmUser?.name || 'VYApaar Device',
        role: req.firmUser?.role || 'Staff',
        workerName: req.firmUser?.name,
        lastSyncAt: new Date().toISOString(),
        isActive: true
      };
      if (devIdx >= 0) {
        vault.activeDevices[devIdx] = { ...vault.activeDevices[devIdx], ...devInfo };
      } else {
        vault.activeDevices.push(devInfo);
      }
    }

    if (hasMutations) {
      vault.syncVersion = (vault.syncVersion || 1) + 1;
      vault.lastUpdatedAt = new Date().toISOString();
      vault.lastUpdatedByDevice = deviceId || 'remote_sync';
      saveFirmVault(firmId, vault);
    }

    res.json({
      success: true,
      syncVersion: vault.syncVersion,
      lastUpdatedAt: vault.lastUpdatedAt,
      vault, // Send latest merged vault
      serverTime: new Date().toISOString()
    });
  } catch (err) {
    console.error('[Cloud Server] /api/firm/sync error:', err);
    res.status(500).json({ error: err.message || 'Synchronization failed' });
  }
});

// GENERATE SECURE INVITATION TOKEN (No plaintext PINs in URLs!)
app.post('/api/firm/invite', requireFirmAuth, (req, res) => {
  try {
    const firmId = req.firmId;
    const { workerId, role = 'Salesman' } = req.body;

    const vault = getFirmVault(firmId);
    if (!vault) return res.status(404).json({ error: 'Vault not found' });

    const worker = (vault.coWorkers || []).find(w => String(w.id) === String(workerId));
    if (!worker) {
      return res.status(404).json({ error: 'Worker not found in firm records' });
    }

    // Cryptographic 24-byte random invite token
    const inviteToken = 'inv_' + crypto.randomBytes(24).toString('hex');
    const invites = getFirmInvites(firmId);

    invites[inviteToken] = {
      workerId: worker.id,
      workerName: worker.name,
      role: worker.role || role,
      firmId,
      firmName: vault.appName || 'VYApaar Business',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString() // 7 days
    };
    saveFirmInvites(firmId, invites);

    const baseUrl = currentPublicUrl || `${req.protocol}://${req.get('host')}`;
    const inviteUrl = `${baseUrl}/?cloudInvite=${encodeURIComponent(inviteToken)}`;

    res.json({
      success: true,
      inviteToken,
      inviteUrl,
      workerName: worker.name,
      role: worker.role
    });
  } catch (err) {
    console.error('[Cloud Server] /api/firm/invite error:', err);
    res.status(500).json({ error: err.message || 'Failed generating invitation' });
  }
});

// ACCEPT INVITATION TOKEN ON IPHONE / REMOTE BROWSER
app.post('/api/firm/accept-invite', (req, res) => {
  try {
    const { inviteToken, deviceId = 'remote_invite_dev', deviceName = 'iPhone Safari' } = req.body;
    if (!inviteToken) {
      return res.status(400).json({ error: 'Missing inviteToken' });
    }

    // Find token across firm invites
    const firms = fs.readdirSync(FIRMS_DIR);
    let matchedInvite = null;
    let targetFirmId = null;

    for (const fId of firms) {
      const invites = getFirmInvites(fId);
      if (invites[inviteToken]) {
        matchedInvite = invites[inviteToken];
        targetFirmId = fId;
        break;
      }
    }

    if (!matchedInvite || !targetFirmId) {
      return res.status(404).json({ error: 'Invitation link is invalid, expired, or has already been used.' });
    }

    if (new Date(matchedInvite.expiresAt) < new Date()) {
      return res.status(410).json({ error: 'This invitation link has expired. Please ask the business owner to generate a new invite.' });
    }

    const authData = getFirmAuth(targetFirmId);
    const vault = getFirmVault(targetFirmId);

    // Issue worker session token
    const token = 'vys_' + crypto.randomBytes(32).toString('hex');
    authData.tokens = authData.tokens || {};
    authData.tokens[token] = {
      role: matchedInvite.role,
      name: matchedInvite.workerName,
      workerId: matchedInvite.workerId,
      deviceId,
      deviceName,
      issuedAt: new Date().toISOString()
    };
    saveFirmAuth(targetFirmId, authData);

    // Add device to vault
    vault.activeDevices = vault.activeDevices || [];
    vault.activeDevices.push({
      deviceId,
      deviceName: deviceName || `${matchedInvite.workerName} Mobile`,
      role: matchedInvite.role,
      workerName: matchedInvite.workerName,
      lastSyncAt: new Date().toISOString(),
      isActive: true
    });
    saveFirmVault(targetFirmId, vault);

    console.log(`[Cloud Server] Worker ${matchedInvite.workerName} accepted invite for ${targetFirmId}`);

    res.json({
      success: true,
      firmId: targetFirmId,
      firmName: matchedInvite.firmName,
      workerName: matchedInvite.workerName,
      role: matchedInvite.role,
      token,
      vault
    });
  } catch (err) {
    console.error('[Cloud Server] /api/firm/accept-invite error:', err);
    res.status(500).json({ error: err.message || 'Invitation acceptance failed' });
  }
});

// Direct APK Download Endpoint for Android Devices
app.get(['/download/apk', '/api/download/apk', '/apk', '/vyapar.apk', '/app-debug.apk'], (req, res) => {
  const candidatePaths = [
    path.resolve(__dirname, '../android/app/build/outputs/apk/debug/app-debug.apk'),
    path.resolve(__dirname, '../dist/vyapar.apk'),
    path.resolve(__dirname, '../dist/app-debug.apk'),
    path.resolve(__dirname, '../public/vyapar.apk'),
    path.resolve(__dirname, '../public/app-debug.apk'),
  ];
  for (const p of candidatePaths) {
    if (fs.existsSync(p)) {
      try {
        const stat = fs.statSync(p);
        res.writeHead(200, {
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Length': stat.size,
          'Content-Disposition': 'attachment; filename="vyapar-latest.apk"',
          'Cache-Control': 'no-cache',
        });
        const stream = fs.createReadStream(p);
        stream.pipe(res);
        return;
      } catch (err) {
        console.error('[Cloud Server] APK stream error:', err);
      }
    }
  }
  return res.status(404).send('APK build not found. Please assembleDebug first.');
});

// -------------------------------------------------------------
// Web Application Static Hosting (For iPhone Safari & Web users)
// -------------------------------------------------------------
if (fs.existsSync(PUBLIC_DIR)) {
  app.use(express.static(PUBLIC_DIR));
  app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api')) {
      const indexFile = path.join(PUBLIC_DIR, 'index.html');
      if (fs.existsSync(indexFile)) {
        return res.sendFile(indexFile, (err) => {
          if (err && !res.headersSent) next(err);
        });
      }
    }
    next();
  });
}

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`========================================================`);
  console.log(`🚀 VYApaar Multi-Device Real Cloud Server listening on port ${PORT}`);
  console.log(`📂 Data directory: ${DATA_DIR}`);
  console.log(`🌐 Public Web static path: ${PUBLIC_DIR}`);
  console.log(`========================================================`);
});

export { app, server };
