"""Only platform-mounted files select models, tools, and skills."""
from pathlib import Path
from typing import Annotated, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, HttpUrl, field_validator


class Config(BaseModel):
    model_config = ConfigDict(extra="forbid")
    provider: Literal["openai", "anthropic"]
    model: str = Field(min_length=1, max_length=128)
    base_url: HttpUrl
    tool_gateway: HttpUrl | None = None
    tools: list[Annotated[str, Field(pattern=r"^[\w.-]{1,64}$")]] = Field(default_factory=list, max_length=16)
    skills: list[Annotated[str, Field(pattern=r"^[a-z0-9]+(-[a-z0-9]+)*$", max_length=64)]] = Field(default_factory=list, max_length=16)

    def service_gateway(self) -> str | None:
        if not self.tools:
            return None
        if self.tool_gateway is None:
            raise ValueError("service tools require a managed gateway")
        return str(self.tool_gateway)

    @field_validator("base_url", "tool_gateway")
    @classmethod
    def no_embedded_credentials(cls, url):
        if url and (url.username or url.password or url.query or url.fragment):
            raise ValueError("credentials and query parameters are not allowed in endpoints")
        return url

    @field_validator("tools", "skills")
    @classmethod
    def distinct(cls, names):
        reserved = {"load_skill", "dios_task_submit", "dios_task_get", "dios_task_list"}
        if len(set(names)) != len(names) or reserved.intersection(names):
            raise ValueError("duplicate or reserved name")
        return names


def skills(root: Path, selected: list[str]):
    descriptions = {}
    paths = {}
    for name in selected:
        path = root / name / "SKILL.md"
        if path.resolve() != root.resolve() / name / "SKILL.md" or path.stat().st_size > 65536:
            raise ValueError("invalid skill path")
        with path.open(encoding="utf-8") as source:
            if source.readline().strip() != "---":
                raise ValueError("missing skill metadata")
            lines = []
            for line in source:
                if line.strip() == "---":
                    break
                lines.append(line)
            else:
                raise ValueError("incomplete skill metadata")
            meta = yaml.safe_load("".join(lines))
            if meta["name"] != name or not isinstance(meta["description"], str) or not meta["description"].strip():
                raise ValueError("invalid skill metadata")
            descriptions[name] = meta["description"]
            paths[name] = (path, len(lines) + 2)

    def load_skill(name: str) -> str:
        """Read the selected skill instructions when needed."""
        if name not in paths:
            raise ValueError("skill not granted")
        path, offset = paths[name]
        return "\n".join(path.read_text(encoding="utf-8").splitlines()[offset:]).strip()

    return "\n".join(f"{k}: {v}" for k, v in descriptions.items()), load_skill


def configuration():
    config = Config.model_validate_json(Path("/opt/dios/agent.json").read_bytes())
    key = Path("/run/secrets/model_key").read_text().strip()
    if not key:
        raise ValueError("missing model credential")
    return config, key


def make_agent(config: Config, key: str, transport=None):
    from pydantic_ai import Agent, Tool
    from pydantic_ai.mcp import MCPToolset

    options = dict(base_url=str(config.base_url), api_key=key)
    if config.provider == "openai":
        from pydantic_ai.models.openai import OpenAIChatModel
        from pydantic_ai.providers.openai import OpenAIProvider
        model = OpenAIChatModel(config.model, provider=OpenAIProvider(**options))
    else:
        from pydantic_ai.models.anthropic import AnthropicModel
        from pydantic_ai.providers.anthropic import AnthropicProvider
        model = AnthropicModel(config.model, provider=AnthropicProvider(**options))
    toolsets = []
    if config.tools:
        if transport is None:
            raise ValueError("tool channel required")
        mcp = MCPToolset(transport, tool_error_behavior="error", prefer_tasks=False)
        toolsets.append(mcp.filtered(lambda ctx, tool: tool.name in config.tools))
    instructions = "Answer the user's request using only available tools."
    catalog, load = skills(Path("/opt/dios/skills"), config.skills)
    if catalog:
        instructions += "\nUse load_skill when relevant:\n" + catalog
    return Agent(model, instructions=instructions, tools=[Tool(load, ui_visibility="private")] if catalog else [],
                 toolsets=toolsets, retries=0)
