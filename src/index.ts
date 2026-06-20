#!/usr/bin/env bun
import { runScan } from "./cli/scan.ts";
import { printRootHelp } from "./cli/help.ts";

async function main(argv: readonly string[]): Promise<number> {
  const subcommand = argv[0];

  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    if (argv[1] === "scan") {
      const { printScanHelp } = await import("./cli/help.ts");
      printScanHelp();
      return 0;
    }
    if (argv[1] === "db") {
      const sub = argv[2];
      if (sub === "update") {
        const { printDbUpdateHelp } = await import("./cli/help.ts");
        printDbUpdateHelp();
        return 0;
      }
      if (sub === "sync") {
        const { printDbSyncHelp } = await import("./cli/help.ts");
        printDbSyncHelp();
        return 0;
      }
      if (sub === "status") {
        const { printDbStatusHelp } = await import("./cli/help.ts");
        printDbStatusHelp();
        return 0;
      }
      if (sub === "path") {
        const { printDbPathHelp } = await import("./cli/help.ts");
        printDbPathHelp();
        return 0;
      }
    }
    printRootHelp();
    return 0;
  }

  if (subcommand === "scan") {
    return runScan(argv.slice(1));
  }

  if (subcommand === "db") {
    try {
      const { runDb } = await import("./cli/db.ts");
      return runDb(argv.slice(1));
    } catch {
      process.stderr.write(`error: 'db' subcommand is not yet implemented\n`);
      return 2;
    }
  }

  process.stderr.write(`error: unknown subcommand: ${subcommand}\n`);
  printRootHelp(process.stderr);
  return 2;
}

const exitCode = await main(process.argv.slice(2));
process.exit(exitCode);
