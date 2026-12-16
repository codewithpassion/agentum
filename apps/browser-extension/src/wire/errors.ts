/** A breach of the wire contract. The client drops the session on it. */
export class ProtocolError extends Error {
  override readonly name = "ProtocolError";
}
