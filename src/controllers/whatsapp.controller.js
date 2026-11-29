import * as svc from '../services/whatsapp.service.js';

const tenantOf = (req) => req.headers['x-tenant-id'] || req.query.tenant || req.query.tenantId || req.body?.tenantId || 'main';

export const getStatus = (req, res) => res.json({ status: true, data: svc.getStatus(tenantOf(req)) });

export const listSessions = (req, res) => res.json({ status: true, data: svc.listSessions() });

// NON-BLOCKING — guide: return right away, QR comes via Socket.IO
export const connect = (req, res) => {
  svc.initializeSession(tenantOf(req), req.body?.force === true).catch(() => {});
  return res.json({ status: true, data: svc.getStatus(tenantOf(req)) });
};

export const requestPairingCode = async (req, res) => {
  try {
    const data = await svc.requestPairingCode(tenantOf(req), req.body?.phoneNumber);
    res.json({ status: true, data });
  } catch (e) { res.status(400).json({ status: false, error: e.message }); }
};

export const sendMessage = async (req, res) => {
  try {
    const data = await svc.sendMessage(tenantOf(req), req.body || {});
    res.json({ status: true, data });
  } catch (e) { res.status(400).json({ status: false, error: e.message }); }
};

export const disconnect = async (req, res) => {
  const data = await svc.disconnectSession(tenantOf(req), req.body?.wipeAuth === true);
  res.json({ status: true, data });
};

export const getMessages = (req, res) => res.json({ status: true, data: svc.getIncomingMessages(tenantOf(req)) });

export const getAutoReply = (req, res) => res.json({ status: true, data: svc.getAutoReply(tenantOf(req)) });

export const setAutoReply = (req, res) => {
  const data = svc.setAutoReply(tenantOf(req), req.body || {});
  res.json({ status: true, data });
};
