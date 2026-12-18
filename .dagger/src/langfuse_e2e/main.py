"""Dagger port of .rwx/image.yml: build web + worker, then run deploy/e2e/run.sh.

  dagger call e2e --source=. --hotdata-api-key=env:HOTDATA_API_KEY \
    --hotdata-workspace-id=env:HOTDATA_WORKSPACE_ID --hotdata-database-id=env:HOTDATA_DATABASE_ID
  dagger call bombadil --source=. ...same secrets
"""

import dagger
from dagger import dag, function, object_type

NODE = "26.0.0"
CHROME = "158.0.8127.107"
CHROME_SHA = "6cd5523dce2a8fe69e1578f36602afcee2ddda3d89ca8030abe25d60929353f7"
BOMBADIL_SHA = "d9d1d2832cb23c874744a4f20526d2064ce8571c31f8ecd01ddf8e1c44da4814"
CHROME_DEPS = (
    "unzip fonts-liberation libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libcairo2 "
    "libcups2t64 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 "
    "libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2"
)


def sh(script: str) -> list[str]:
    return ["bash", "-euo", "pipefail", "-c", script]


@object_type
class LangfuseE2e:
    def _system(self) -> dagger.Container:
        return (
            dag.container()
            .from_("ubuntu:26.04")
            .with_env_variable("DEBIAN_FRONTEND", "noninteractive")
            .with_exec(sh(
                "apt-get update && apt-get install -y sudo git curl ca-certificates xz-utils "
                "build-essential python3 pkg-config libssl-dev protobuf-compiler cmake openssl"
            ))
            .with_exec(sh(
                f"curl -fsSL https://nodejs.org/dist/v{NODE}/node-v{NODE}-linux-x64.tar.xz "
                "| tar -xJ -C /usr/local --strip-components=1 "
                "&& npm install -g turbo@2.11.14 pnpm@12.23.0"
            ))
            .with_exec(sh("curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal"))
            .with_env_variable("PATH", "/root/.cargo/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")
        )

    def _image(self, source: dagger.Directory) -> dagger.Container:
        """Built checkout at /app (the RWX `image` task)."""
        return (
            self._system()
            .with_directory("/app", source, exclude=["**/node_modules", ".git", "**/.next", "**/dist", ".context"])
            .with_workdir("/app")
            .with_env_variable("DOCKER_BUILD", "1")
            .with_env_variable("NEXT_MANUAL_SIG_HANDLE", "true")
            .with_env_variable("CI", "1")
            .with_env_variable("NEXT_TELEMETRY_DISABLED", "1")
            .with_mounted_cache("/root/.local/share/pnpm/store", dag.cache_volume("pnpm-store"))
            .with_exec(sh(
                "BULLMQ_SHA=$(git ls-remote https://github.com/elviskahoro/modal-bullmq.git main | cut -f1) && "
                "sed -i \"s#modal-bullmq\\#main#modal-bullmq\\#${BULLMQ_SHA}#\" pnpm-workspace.yaml && "
                "pnpm install --no-frozen-lockfile && "
                "NODE_OPTIONS=--max-old-space-size=28000 turbo run build --filter=web --filter=worker"
            ))
        )

    def _with_hotdata(self, c: dagger.Container, key, ws, db) -> dagger.Container:
        return (
            c.with_secret_variable("HOTDATA_API_KEY", key)
            .with_secret_variable("HOTDATA_WORKSPACE_ID", ws)
            .with_secret_variable("HOTDATA_DATABASE_ID", db)
        )

    @function
    def image(self, source: dagger.Directory) -> dagger.Container:
        """Build the web + worker checkout."""
        return self._image(source)

    @function
    async def e2e(
        self,
        source: dagger.Directory,
        hotdata_api_key: dagger.Secret,
        hotdata_workspace_id: dagger.Secret,
        hotdata_database_id: dagger.Secret,
    ) -> str:
        """Bootstrap the Hotdata schema, send an OTLP trace, wait for it in Hotdata."""
        c = self._with_hotdata(self._image(source), hotdata_api_key, hotdata_workspace_id, hotdata_database_id)
        return await c.with_exec(sh("timeout 900 bash /app/deploy/e2e/run.sh < /dev/null")).stdout()

    @function
    async def bombadil(
        self,
        source: dagger.Directory,
        hotdata_api_key: dagger.Secret,
        hotdata_workspace_id: dagger.Secret,
        hotdata_database_id: dagger.Secret,
        time_limit: str = "2m",
    ) -> str:
        """Fuzz the running web app with Bombadil in headless Chrome."""
        c = (
            self._image(source)
            .with_exec(sh(
                f"curl -fsSL https://storage.googleapis.com/chrome-for-testing-public/{CHROME}/linux64/chrome-linux64.zip -o /tmp/c.zip "
                f"&& echo '{CHROME_SHA}  /tmp/c.zip' | sha256sum -c - && apt-get update && apt-get install -y --no-install-recommends {CHROME_DEPS} "
                "&& mkdir -p /opt/chrome && unzip -q /tmp/c.zip -d /opt/chrome && ln -sf /opt/chrome/chrome-linux64/chrome /usr/local/bin/google-chrome"
            ))
            .with_exec(sh(
                "curl -fsSL -o /usr/local/bin/bombadil https://github.com/antithesishq/bombadil/releases/download/v0.8.0/bombadil-x86_64-linux "
                f"&& echo '{BOMBADIL_SHA}  /usr/local/bin/bombadil' | sha256sum -c - && chmod +x /usr/local/bin/bombadil"
            ))
            .with_env_variable("BOMBADIL", "1")
            .with_env_variable("TIME_LIMIT", time_limit)
        )
        c = self._with_hotdata(c, hotdata_api_key, hotdata_workspace_id, hotdata_database_id)
        return await c.with_exec(sh("timeout 900 bash /app/deploy/e2e/run.sh < /dev/null")).stdout()
