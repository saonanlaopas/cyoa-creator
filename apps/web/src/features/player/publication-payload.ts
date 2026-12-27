export function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  const bytes = Uint8Array as Uint8ArrayConstructor & {
    fromBase64?: (input: string) => Uint8Array<ArrayBuffer>;
  };
  if (typeof bytes.fromBase64 === "function") {
    try {
      return bytes.fromBase64(value);
    } catch (error) {
      // Keep the historical atob diagnostic for malformed Base64. Allocation
      // failures propagate without attempting another allocation.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const binary = atob(value);
  const output = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) output[i] = binary.charCodeAt(i);
  return output;
}

export function decodePublicationPayload(value: string): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64(value));
}
