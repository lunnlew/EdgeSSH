/** PEM/DER 基础读取：元素/子节点解析、OID 解码与 INTEGER/OCTET/BIT STRING 校验。 */

export interface DERChild { tag: number; value: Uint8Array }

export function readDERElement(data: Uint8Array, offset: number, label: string): { tag: number; value: Uint8Array; end: number } {
  if (offset >= data.length) throw new Error(`Malformed ${label}: unexpected end of DER data`);
  const tag = data[offset++];
  if ((tag & 0x1f) === 0x1f) throw new Error(`Malformed ${label}: unsupported DER tag`);
  if (offset >= data.length) throw new Error(`Malformed ${label}: truncated DER length`);
  let length = data[offset++];
  if ((length & 0x80) !== 0) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || offset + count > data.length) throw new Error(`Malformed ${label}: invalid DER length`);
    if (data[offset] === 0) throw new Error(`Malformed ${label}: non-canonical DER length`);
    length = 0;
    for (let index = 0; index < count; index++) length = length * 256 + data[offset + index];
    offset += count;
    if (length < 0x80) throw new Error(`Malformed ${label}: non-canonical DER length`);
  }
  const end = offset + length;
  if (end > data.length) throw new Error(`Malformed ${label}: DER element exceeds data`);
  return { tag, value: data.subarray(offset, end), end };
}

export function readDERChildren(data: Uint8Array, label: string): DERChild[] {
  const children: DERChild[] = [];
  let offset = 0;
  while (offset < data.length) {
    const element = readDERElement(data, offset, label);
    children.push({ tag: element.tag, value: element.value });
    offset = element.end;
  }
  return children;
}

export function parseSequence(data: Uint8Array, label: string): Uint8Array {
  const element = readDERElement(data, 0, label);
  if (element.tag !== 0x30) throw new Error(`Malformed ${label}: expected SEQUENCE`);
  if (element.end !== data.length) throw new Error(`Malformed ${label}: trailing data`);
  return element.value;
}

export function decodeOID(value: Uint8Array, label: string): string {
  if (value.length === 0) throw new Error(`Malformed ${label}: empty OID`);
  const arcs: number[] = [];
  let current = 0;
  let open = false;
  for (const byte of value) {
    if (!open && byte === 0x80) throw new Error(`Malformed ${label}: non-canonical OID`);
    open = true;
    if (current > Math.floor((Number.MAX_SAFE_INTEGER - 127) / 128)) throw new Error(`Malformed ${label}: OID is too large`);
    current = current * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      arcs.push(current);
      current = 0;
      open = false;
    }
  }
  if (open || arcs.length === 0) throw new Error(`Malformed ${label}: truncated OID`);
  const first = arcs.shift()!;
  const root = first < 40 ? 0 : first < 80 ? 1 : 2;
  return [root, first - root * 40, ...arcs].join('.');
}

export function readOID(child: DERChild, label: string): string {
  if (child.tag !== 0x06) throw new Error(`Malformed ${label}: expected OBJECT IDENTIFIER`);
  return decodeOID(child.value, label);
}

export function readIntegerBytes(child: DERChild, label: string): Uint8Array {
  if (child.tag !== 0x02) throw new Error(`Malformed ${label}: expected INTEGER`);
  const value = child.value;
  if (value.length === 0) throw new Error(`Malformed ${label}: empty INTEGER`);
  if ((value[0] & 0x80) !== 0) throw new Error(`Malformed ${label}: negative INTEGER`);
  if (value.length > 1 && value[0] === 0 && (value[1] & 0x80) === 0) throw new Error(`Malformed ${label}: non-canonical INTEGER`);
  const start = value[0] === 0 ? 1 : 0;
  if (start === value.length) throw new Error(`Malformed ${label}: INTEGER is zero`);
  return value.slice(start);
}

export function readIntegerNumber(child: DERChild, label: string): number {
  if (child.tag !== 0x02) throw new Error(`Malformed ${label}: expected INTEGER`);
  let value = child.value;
  if (value.length === 0) throw new Error(`Malformed ${label}: empty INTEGER`);
  if ((value[0] & 0x80) !== 0) throw new Error(`Malformed ${label}: negative INTEGER`);
  if (value.length > 1 && value[0] === 0 && (value[1] & 0x80) === 0) throw new Error(`Malformed ${label}: non-canonical INTEGER`);
  if (value[0] === 0) value = value.subarray(1);
  if (value.length > 4) throw new Error(`Malformed ${label}: INTEGER is too large`);
  let result = 0;
  for (const byte of value) result = result * 256 + byte;
  return result;
}

export function readOctetString(child: DERChild, label: string): Uint8Array {
  if (child.tag !== 0x04) throw new Error(`Malformed ${label}: expected OCTET STRING`);
  return child.value;
}

export function readBitString(child: DERChild, label: string): Uint8Array {
  if (child.tag !== 0x03) throw new Error(`Malformed ${label}: expected BIT STRING`);
  if (child.value.length < 2 || child.value[0] !== 0) throw new Error(`Malformed ${label}: invalid BIT STRING`);
  return child.value.slice(1);
}
