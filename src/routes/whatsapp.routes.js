import { Router } from 'express';
import * as ctrl from '../controllers/whatsapp.controller.js';

const router = Router();
router.get('/status', ctrl.getStatus);
router.get('/sessions', ctrl.listSessions);
router.post('/connect', ctrl.connect);
router.post('/pair-code', ctrl.requestPairingCode);
router.post('/send', ctrl.sendMessage);
router.post('/disconnect', ctrl.disconnect);
router.get('/messages', ctrl.getMessages);
router.get('/auto-reply', ctrl.getAutoReply);
router.post('/auto-reply', ctrl.setAutoReply);
export default router;
