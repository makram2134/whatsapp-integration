import { Router } from 'express';
import * as p from '../controllers/platform.controller.js';

const router = Router();
// Upload + groups schedule
router.post('/upload', (req, res) => p.uploadMiddleware(req, res, (err) => {
  if (err) return res.status(400).json({ status: false, error: err.message || 'Upload failed.' });
  p.uploadFile(req, res);
}));
router.get('/groups-schedule', p.getGroupsSchedule);
// Accounts (v5.7 multi-account)
router.get('/accounts', p.getAccounts);
router.post('/accounts', p.createAccount);
// AI Chatbot (Gemini)
router.get('/ai/models', p.getAiModels);
router.post('/ai/probe', p.probeAiModel);
router.post('/ai/refresh-models', p.refreshAiModels);
router.post('/ai/key', p.saveAiKey);
router.delete('/ai/key', p.deleteAiKey);
router.post('/ai/instructions-file', (req, res) => p.instrFileMiddleware(req, res, (err) => {
  if (err) return res.status(400).json({ status: false, error: err.message || 'Upload failed.' });
  p.uploadAiInstructionFile(req, res);
}));
router.delete('/ai/instructions-file', p.deleteAiInstructionFile);
router.get('/ai/memory/:chatId', p.getAiMemory);
router.get('/ai/settings', p.getAiSettings);
router.post('/ai/settings', p.setAiSettings);
router.get('/ai/accounts-status', p.getAiAccountsStatus);
router.post('/ai/copy', p.copyAiSettings);
router.post('/ai/test', p.testAi);
// Group Creator (v5.8)
router.post('/group-creator', p.createGroupCreatorJob);
router.get('/group-creator', p.listGroupCreatorJobs);
router.get('/group-creator/:id', p.getGroupCreatorJob);
router.post('/group-creator/:id/cancel', p.cancelGroupCreatorJob);
// Health + Warm-Up (v5.6)
router.get('/health', p.getHealth);
router.get('/warmup', p.getWarmup);
router.post('/warmup', p.setWarmup);
// Conversations / Live Chat
router.get('/conversations', p.getConversations);
router.post('/conversations/:chatId/status', p.setConversationStatus);
// Files & Media
router.get('/uploads', p.listUploads);
router.delete('/uploads/:file', p.deleteUpload);
router.get('/conversations/:chatId/messages', p.getConversationMessages);
router.post('/conversations/:chatId/read', p.markRead);
router.post('/conversations/:chatId/unread', p.markUnread);
router.post('/conversations/:chatId/pin', p.pinConversation);
router.post('/conversations/:chatId/archive', p.archiveConversation);
router.delete('/conversations/:chatId', p.deleteConversation);
router.post('/conversations/:chatId/notes', p.addNote);
router.post('/conversations/:chatId/react', p.reactMessage);
router.post('/conversations/:chatId/transfer', p.transferChat);
router.post('/messages/forward', p.forwardMessage);
router.get('/presence/:chatId', p.getPresence);
router.get('/profile-pic', p.getProfilePic);
// Templates
router.get('/templates', p.getTemplates);
router.post('/templates', p.createTemplate);
router.delete('/templates/:id', p.deleteTemplate);
// Recurring
router.get('/recurring', p.getRecurring);
router.post('/recurring', p.createRecurring);
router.post('/recurring/:id/:action', p.setRecurringStatus);
// Quick replies
router.get('/quick-replies', p.getQuickReplies);
router.post('/quick-replies', p.createQuickReply);
router.delete('/quick-replies/:id', p.deleteQuickReply);
// Automation + follow-ups
router.get('/automation', p.getAutomation);
router.post('/automation', p.setAutomation);
router.get('/followups', p.getFollowups);
router.post('/followups', p.createFollowup);
router.post('/followups/:id/done', p.setFollowupDone);
// Staff / team / activity
router.get('/staff', p.getStaff);
router.post('/staff', p.createStaff);
router.delete('/staff/:id', p.deleteStaff);
router.get('/activity', p.getActivityLog);
// Notifications
router.get('/notifications', p.getNotifications);
router.post('/notifications/read', p.markNotificationsRead);
// Search + analytics
router.get('/search', p.searchAll);
router.get('/analytics', p.getPlatformAnalytics);
export default router;
