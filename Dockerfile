FROM node:24-slim AS builder
WORKDIR /source
RUN corepack enable
COPY . .
ARG PRODUCT_NAME
ARG PRODUCT_ID
RUN mkdir /release && if [ -f .product-build.json ]; then \
      node --input-type=module -e "import {loadProductConfig} from './scripts/product-config.mjs';loadProductConfig()" && cp -a . /release; \
    else node scripts/product.mjs prepare && cp -a "$(node scripts/product.mjs path)/." /release; fi
WORKDIR /release
RUN pnpm install --frozen-lockfile && pnpm build

FROM node:24-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /release ./
EXPOSE 4173
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4173/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "scripts/product-container.mjs"]
