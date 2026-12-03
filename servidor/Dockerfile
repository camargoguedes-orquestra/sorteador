# Dockerfile da API do Sorteador (Node.js 22, sem framework; banco SQLite nativo do Node).
#
# O CONTEXTO de build é a RAIZ do projeto (compose: build: {context: ., dockerfile: servidor/Dockerfile}),
# porque o servidor reaproveita site/js/auditoria.js (e as dependências dele) para validar os pacotes.
# Os arquivos aceitos no contexto estão em servidor/Dockerfile.dockerignore.
FROM node:22-alpine

# Sem cache do npm, sem aviso de atualização, modo produção.
ENV NODE_ENV=production \
    NPM_CONFIG_UPDATE_NOTIFIER=false \
    PORTA_API=3001 \
    DIRETORIO_DADOS=/dados

WORKDIR /app

# 1) Dependências primeiro (camada reaproveitada enquanto o package-lock.json não mudar).
COPY servidor/package.json servidor/package-lock.json ./servidor/
RUN cd servidor && npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# 2) Código do servidor e os três arquivos do protocolo auditável, nos mesmos caminhos relativos
#    que o require usa (servidor/protocolo.js -> ../site/js/auditoria.js -> ./numeros.js, ./vendor/bls-drand.js).
COPY servidor/ ./servidor/
COPY site/js/auditoria.js site/js/numeros.js ./site/js/
COPY site/js/vendor/bls-drand.js ./site/js/vendor/

# 3) Pasta de dados (volume) pertencente ao usuário sem privilégios "node" (uid 1000).
RUN mkdir -p /dados/videos && chown -R node:node /dados && chmod 750 /dados
VOLUME ["/dados"]

USER node
EXPOSE 3001

# Saúde: /api/saude responde {ok:true} quando o banco está acessível.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORTA_API||3001)+'/api/saude').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--disable-warning=ExperimentalWarning", "servidor/principal.js"]
