import type { MediaSource } from "../src/provider.ts";

/**
 * A `MediaSource` over files in memory, by the names that the content has
 * for them, as a test hands them to a provider. `stream` makes its stream
 * of the file and the frame around it in pieces, as a bucket hands out a
 * file, so that a provider that reads it as one piece is found out.
 * `streamed` counts how often a file was asked for as a stream.
 */
export function memoryMedia(
  files: ReadonlyMap<string, Uint8Array>,
  link: MediaSource["link"] = async () => {
    throw new Error("This test serves no file at an address");
  },
): MediaSource & { streamed: Map<string, number> } {
  const streamed = new Map<string, number>();
  const fileOf = (id: string) => {
    const file = files.get(id);
    if (!file) throw new Error(`The test has no file ${id}`);
    return file;
  };
  return {
    streamed,
    read: async (id) => fileOf(id),
    stream: async (id, options) => {
      const frame = options && "before" in options ? options : undefined;
      const bytes = fileOf(id);
      const file =
        options && "offset" in options
          ? bytes.subarray(options.offset, options.offset + options.length)
          : bytes;
      streamed.set(id, (streamed.get(id) ?? 0) + 1);
      const pieces = [
        frame?.before ?? new Uint8Array(),
        ...piecesOf(file, 64 * 1024),
        frame?.after ?? new Uint8Array(),
      ].filter(({ length }) => length > 0);
      const size = pieces.reduce((sum, { length }) => sum + length, 0);
      let next = 0;
      return {
        size,
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            const piece = pieces[next++];
            if (piece) controller.enqueue(piece);
            else controller.close();
          },
        }),
      };
    },
    link,
  };
}

function piecesOf(file: Uint8Array, length: number): Uint8Array[] {
  const pieces: Uint8Array[] = [];
  for (let at = 0; at < file.length; at += length) {
    pieces.push(file.subarray(at, at + length));
  }
  return pieces;
}
