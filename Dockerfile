FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
RUN mkdir -p .wa_sessions
EXPOSE 7860
# Hugging Face Spaces listens on 7860; other hosts override PORT at runtime.
ENV PORT=7860
CMD ["node", "src/server.js"]
