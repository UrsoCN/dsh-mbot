// Shared native stream assembly for trusted auxiliary requests only.
// Request identity and purpose gates stay with the owning Agent/maintenance.
import { BlockAssembler } from '@deepseek-ai/dsh-llm'

export class AuxiliaryResponse {
  constructor(budgetError, maxBytes = 2 * 1024 * 1024) {
    this.assembler = new BlockAssembler()
    this.budgetError = budgetError
    this.maxBytes = maxBytes
    this.bytes = 0
    this.sawFinish = false
  }

  async consume(ctx, request) {
    for await (const chunk of ctx.llm.stream(request)) {
      request.signal.throwIfAborted()
      this.bytes += Buffer.byteLength(JSON.stringify(chunk))
      if (this.bytes > this.maxBytes) throw new Error(this.budgetError)
      this.assembler.push(chunk)
      if (chunk.type === 'finish') this.sawFinish = true
    }
    request.signal.throwIfAborted()
  }

  blocks() { return this.assembler.blocks() }
  get usage() { return this.assembler.usage }
  get finish() { return this.assembler.finish }

  isCompleteText(blocks = this.blocks()) {
    return this.sawFinish && this.finish.kind === 'stop'
      && blocks.every(block => ['text', 'reasoning'].includes(block.type))
  }
}
