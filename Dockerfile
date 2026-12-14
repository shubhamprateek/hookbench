FROM python:3.12-slim
WORKDIR /app
RUN mkdir -p /data && chown 10001:10001 /data
COPY app.py .
COPY web/ web/
USER 10001:10001
ENV HOOKBENCH_DB=/data/hookbench.sqlite3
EXPOSE 8080
CMD ["python", "app.py", "--bind", "0.0.0.0"]
