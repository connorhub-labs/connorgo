FROM python:3.12-slim
WORKDIR /app
COPY . /app
RUN pip install --no-cache-dir ".[playgo]"
# Inside the container ConnorGo listens on all interfaces; publish the port to localhost only (see README).
ENV CONNORGO_HOST=0.0.0.0 CONNORGO_PORT=8101 CONNORGO_HOME=/data
VOLUME /data
EXPOSE 8101
CMD ["connorgo"]
