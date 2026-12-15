FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PYDANTIC_AI_NO_BANNER=1 PYDANTIC_AI_NO_VERSION_CHECK=1 HOME=/tmp
WORKDIR /app
COPY requirements.txt ./
ARG PIP_NO_INDEX=0
RUN --mount=type=bind,source=wheels,target=/wheels --mount=type=bind,source=sdk-wheel,target=/sdk-wheel \
    pip install --no-cache-dir --disable-pip-version-check --find-links=/wheels -r requirements.txt /sdk-wheel/dios_sdk-0.1.23-*.whl && pip check
COPY dual_agent ./dual_agent
USER 10001:10001
EXPOSE 8000
CMD ["python", "-m", "dual_agent", "service"]
