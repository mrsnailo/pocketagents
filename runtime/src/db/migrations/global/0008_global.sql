-- R8a: skills/MCP runtime (settings-skills-mcp-spec §6)
-- 1. skills.required_tools_json: frontmatter requiredTools from SKILL.md
-- 2. skill_versions.source_sha: pinned commit SHA (or hub version) the
--    version snapshot was imported from, for skills.checkUpdate.
-- 3. agent_mcp.tools_json: per-agent MCP tool allowlist. '[]' means the
--    default grant (read-only tools of the server); write tools are opt-in.
ALTER TABLE skills ADD COLUMN required_tools_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE skill_versions ADD COLUMN source_sha TEXT;
ALTER TABLE agent_mcp ADD COLUMN tools_json TEXT NOT NULL DEFAULT '[]';
