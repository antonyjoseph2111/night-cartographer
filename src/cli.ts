#!/usr/bin/env node
import { dispatchCli } from "./cli/dispatch.js";

process.exitCode = await dispatchCli(process.argv.slice(2));
