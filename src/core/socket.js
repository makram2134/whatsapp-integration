import { Server } from 'socket.io';

let io = null;

export const initSocket = (httpServer, corsOrigin) => {
  io = new Server(httpServer, {
    cors: { origin: corsOrigin || '*', credentials: true },
  });
  io.on('connection', (socket) => {
    socket.on('join:tenant', (tenantId) => {
      if (tenantId) socket.join(`tenant:${tenantId}`);
    });
  });
  return io;
};

export const emitToTenant = (tenantId, event, payload) => {
  if (io && tenantId) io.to(`tenant:${tenantId}`).emit(event, payload);
};
