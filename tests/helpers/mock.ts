/**
 * Patch a method on an object/prototype and return a restore function.
 * Restores the exact original own property descriptor (or deletes if added).
 */
export function patchMethod<T extends object, K extends keyof T>(
  target: T,
  key: K,
  impl: T[K]
): () => void {
  const hadOwn = Object.prototype.hasOwnProperty.call(target, key);
  const desc = hadOwn ? Object.getOwnPropertyDescriptor(target, key) : undefined;
  Object.defineProperty(target, key, {
    value: impl,
    configurable: true,
    writable: true,
    enumerable: desc?.enumerable ?? false
  });
  return () => {
    if (hadOwn && desc) {
      Object.defineProperty(target, key, desc);
    } else {
      delete (target as any)[key];
    }
  };
}
