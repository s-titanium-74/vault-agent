import { checkPCloudConnection, loadConfig } from "@vault-agent/core";
import type { Command } from "commander";
import type { CliContext } from "../context.js";

export function registerPCloudCommands(program: Command, context: CliContext) {
  program
    .command("pcloud")
    .description("Inspect the configured pCloud source")
    .command("check")
    .description("Resolve the configured folder and display its scope")
    .action(async () => {
      try {
        const config = loadConfig(context.resolveConfigPath());
        const selection = await checkPCloudConnection(config);
        console.log(JSON.stringify(selection, null, 2));
      } catch (error) {
        const code =
          error instanceof Error && "code" in error
            ? error.code
            : "CONFIG_INVALID";
        console.error(`pCloud connection check failed (${code}).`);
        process.exitCode = 1;
      }
    });
}
