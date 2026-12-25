FROM apify/actor-node:22

COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund \
    && echo "Node version:" && node -v

COPY . ./

CMD ["npm", "start", "--silent"]
