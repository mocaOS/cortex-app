export function verifyDistributionEvidence(input: {
  mcpToolCount: number;
  mcpCliImports: number;
  newEnvVars: number;
  licenseAuditOk: boolean;
  hosts: readonly {
    host: string;
    mode: "real_installed_subprocess" | "mock" | "unmeasured";
    passed: boolean;
  }[];
}): {
  ok: boolean;
  qualifiedHosts: string[];
  unmeasuredHosts: string[];
  errors: string[];
} {
  const errors: string[] = [];
  const qualifiedHosts: string[] = [];
  const unmeasuredHosts: string[] = [];
  if (input === null || typeof input !== "object") {
    return {
      ok: false,
      qualifiedHosts,
      unmeasuredHosts,
      errors: ["distribution evidence input is missing"],
    };
  }

  if (input.mcpToolCount !== 8) {
    errors.push(`expected exactly 8 MCP tools, got ${String(input.mcpToolCount)}`);
  }
  if (input.mcpCliImports !== 0) {
    errors.push(`expected 0 MCP CLI imports, got ${String(input.mcpCliImports)}`);
  }
  if (input.newEnvVars !== 0) {
    errors.push(`expected 0 new environment variables, got ${String(input.newEnvVars)}`);
  }
  if (input.licenseAuditOk !== true) {
    errors.push("license audit did not pass");
  }

  if (!Array.isArray(input.hosts)) {
    errors.push("host evidence list is missing");
  } else {
    const seen = new Set<string>();
    for (let index = 0; index < input.hosts.length; index += 1) {
      const entry: unknown = input.hosts[index];
      if (
        entry === null ||
        typeof entry !== "object" ||
        Array.isArray(entry)
      ) {
        errors.push(`host evidence at index ${index} is invalid`);
        continue;
      }
      const record = entry as Record<string, unknown>;
      const rawHost = record["host"];
      const name = typeof rawHost === "string" ? rawHost.trim() : "";
      if (name.length === 0) {
        errors.push("host evidence has an empty or invalid name");
        continue;
      }
      if (seen.has(name)) {
        errors.push(`duplicate host evidence for ${name}`);
        continue;
      }
      seen.add(name);

      const passed = record["passed"];
      if (typeof passed !== "boolean") {
        errors.push(`host ${name} has invalid passed evidence`);
        continue;
      }

      const mode: unknown = record["mode"];
      if (mode === "real_installed_subprocess") {
        if (passed) {
          qualifiedHosts.push(name);
        } else {
          errors.push(`installed host ${name} did not pass verification`);
        }
      } else if (mode === "unmeasured") {
        unmeasuredHosts.push(name);
        if (passed) {
          errors.push(`unmeasured host ${name} cannot claim passed coverage`);
        }
      } else if (mode === "mock") {
        if (passed) {
          errors.push(`mock host ${name} cannot claim installed coverage`);
        }
      } else {
        errors.push(`host ${name} has unsupported mode ${String(mode)}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    qualifiedHosts,
    unmeasuredHosts,
    errors,
  };
}
