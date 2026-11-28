FROM node:22-slim
WORKDIR /embed
COPY package.json ./
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
RUN npm install --omit=dev
COPY models ./models
COPY server.mjs ./
CMD ["node", "--max-old-space-size=256", "server.mjs"]
