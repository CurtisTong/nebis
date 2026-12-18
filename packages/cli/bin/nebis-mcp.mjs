#!/usr/bin/env node
import { serveMcpStdio } from '../src/mcp.mjs'

await serveMcpStdio({ cwd: process.cwd() })
