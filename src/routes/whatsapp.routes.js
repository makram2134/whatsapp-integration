import { Router } from 'express';
import * as ctrl from '../controllers/whatsapp.controller.js';

const router = Router();
router.get('/status', ctrl.getStatus);
router.post('/connect', ctrl.connect);
router.post('/pair-code', ctrl.requestPairingCode);
router.post('/send', ctrl.sendMessage);
router.post('/disconnect', ctrl.disconnect);
export default router;
