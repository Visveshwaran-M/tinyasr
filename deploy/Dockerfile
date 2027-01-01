# Build from the project root:  docker build -f deploy/Dockerfile -t tinyasr-web .
# Run:                          docker run -d -p 8080:8080 --restart unless-stopped tinyasr-web
FROM nginxinc/nginx-unprivileged:stable-alpine
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY LICENSE /usr/share/nginx/html/LICENSE
COPY web/index.html web/metrics.js web/vocab.js web/ui.css web/sw.js web/*.wasm /usr/share/nginx/html/web/
COPY models/ /usr/share/nginx/html/models/
EXPOSE 8080
