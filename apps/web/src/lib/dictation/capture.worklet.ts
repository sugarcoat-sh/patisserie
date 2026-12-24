/* Hands the microphone's sound to the page, in pieces of about a twentieth of a second. Runs on the browser's audio thread */

declare class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void

const PIECE = 2048

registerProcessor('capture', class extends AudioWorkletProcessor {
  private piece = new Float32Array(PIECE)
  private length = 0

  public process([input]: Float32Array[][]): boolean {
    const sound = input?.[0]
    if (!sound) return true
    // Browsers hand over 128 samples at a time, and PIECE is a multiple of it
    this.piece.set(sound, this.length)
    this.length += sound.length
    if (this.length >= PIECE) {
      this.port.postMessage(this.piece, [this.piece.buffer])
      this.piece = new Float32Array(PIECE)
      this.length = 0
    }
    return true
  }
})
