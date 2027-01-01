type Returnable = ArrayBufferLike & { transfer?(size: number): unknown };

// WHY: buffers of this size wait long for the garbage collector; moving one into an empty buffer gives it back at once.
export function free(...held: readonly unknown[]): void {
	for (const each of held)
		if (ArrayBuffer.isView(each) && each.buffer.byteLength) (each.buffer as Returnable).transfer?.(0);
}
