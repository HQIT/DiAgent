"""Only platform-mounted files select models, tools, and skills."""
from pathlib import Path
from stat import S_ISREG
from typing import Annotated, Literal

import yaml
from pydantic import BaseModel, ConfigDict, Field, HttpUrl, field_validator


SkillName = Annotated[str, Field(pattern=r"^[a-z0-9]+(-[a-z0-9]+)*$", max_length=64)]


class Config(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True, frozen=True)
    provider: Literal["openai", "anthropic"]
    model: str = Field(min_length=1, max_length=128)
    base_url: HttpUrl
    tools: tuple[Annotated[str, Field(pattern=r"^[\w.-]{1,64}$")], ...] = Field(default_factory=tuple, max_length=16)
    skills: tuple[SkillName, ...] = Field(default_factory=tuple, max_length=16)

    @field_validator("base_url")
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


def skills(root: Path, config: Config):
    descriptions = {}
    bodies = {}
    for name in config.skills:
        path = root / name / "SKILL.md"
        if path.resolve() != root.resolve() / name / "SKILL.md":
            raise ValueError("invalid skill path")
        info = path.stat()
        if not S_ISREG(info.st_mode) or info.st_size > 65536:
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
            if not isinstance(meta, dict) or meta.get("name") != name:
                raise ValueError("invalid skill metadata")
            if not isinstance(meta.get("description"), str) or not meta["description"].strip():
                raise ValueError("invalid skill metadata")
            descriptions[name] = meta["description"]
            bodies[name] = source.read().strip()

    def load_skill(name: str) -> str:
        """Read the selected skill instructions when needed."""
        if name not in bodies:
            raise ValueError("skill not granted")
        return bodies[name]

    return "\n".join(f"{k}: {v}" for k, v in descriptions.items()), load_skill
