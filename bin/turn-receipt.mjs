#!/usr/bin/env node
// CLI wrapper over plugin/receipt-proof.js for external verification fixtures.
import { proveTurnReceipt, pendingReceipt } from '../plugin/receipt-proof.js'

let data = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) data += chunk
try { process.stdout.write(JSON.stringify(await proveTurnReceipt(JSON.parse(data))) + '\n') }
catch { process.stdout.write(JSON.stringify(pendingReceipt('unverified', 'Audit proof could not be validated')) + '\n') }
