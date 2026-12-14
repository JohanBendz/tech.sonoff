'use strict';

const { ZCLDataType } = require('zigbee-clusters');

/**
 * ZCL data types used by the SONOFF Thermostat Core (TP-WGZBA) that
 * zigbee-clusters does not provide: struct (0x4C) and array (0x48).
 *
 * Attribute layout as in zigbee-herdsman-converters, src/devices/sonoff.ts
 * (device "TP-WGZBA", custom cluster "customSonoffTpWgzba").
 */

const ELEMENT = {
  BOOLEAN: 0x10,
  UINT8: 0x20,
  UINT16: 0x21,
  INT16: 0x29,
};

const ELEMENT_IO = {
  [ELEMENT.BOOLEAN]: { size: 1, read: (buf, i) => buf.readUInt8(i) !== 0, write: (buf, v, i) => buf.writeUInt8(v ? 1 : 0, i) },
  [ELEMENT.UINT8]: { size: 1, read: (buf, i) => buf.readUInt8(i), write: (buf, v, i) => buf.writeUInt8(v, i) },
  [ELEMENT.UINT16]: { size: 2, read: (buf, i) => buf.readUInt16LE(i), write: (buf, v, i) => buf.writeUInt16LE(v, i) },
  [ELEMENT.INT16]: { size: 2, read: (buf, i) => buf.readInt16LE(i), write: (buf, v, i) => buf.writeInt16LE(v, i) },
};

/**
 * ZCL struct (0x4C): uint16 element count followed by (type, value) per
 * element. Value in JS: [{ type, value }, ...]. Only the element types this
 * device uses are supported; parsing stops at an unknown element type.
 */
const struct = new ZCLDataType(
  0x4C,
  'struct',
  -2,
  (buf, value, i) => {
    const start = i;
    i = buf.writeUInt16LE(value.length, i);
    for (const element of value) {
      const io = ELEMENT_IO[element.type];
      if (!io) throw new TypeError(`Unsupported struct element type ${element.type}`);
      i = buf.writeUInt8(element.type, i);
      i = io.write(buf, element.value, i);
    }
    return i - start;
  },
  (buf, i, returnLength) => {
    i = i || 0;
    const start = i;
    const result = [];
    if (buf.length >= i + 2) {
      const count = buf.readUInt16LE(i);
      i += 2;
      // 0xFFFF marks an invalid struct
      for (let n = 0; count !== 0xFFFF && n < count && i < buf.length; n++) {
        const type = buf.readUInt8(i);
        const io = ELEMENT_IO[type];
        if (!io || buf.length < i + 1 + io.size) {
          i = buf.length;
          break;
        }
        result.push({ type, value: io.read(buf, i + 1) });
        i += 1 + io.size;
      }
    }
    return returnLength ? { result, length: i - start } : result;
  },
);

/**
 * ZCL array (0x48): element type, uint16 element count, then the elements.
 * Value in JS: the element values. Read only; parsing stops at an element
 * type of unknown size.
 */
const ARRAY_ELEMENT_SIZE = {
  0x08: 1, 0x10: 1, 0x18: 1, 0x20: 1, 0x28: 1, 0x30: 1, 0x09: 2, 0x19: 2, 0x21: 2, 0x29: 2, 0x31: 2,
};
const array = new ZCLDataType(
  0x48,
  'array',
  -3,
  () => {
    throw new TypeError('Writing ZCL arrays is not supported');
  },
  (buf, i, returnLength) => {
    i = i || 0;
    const start = i;
    const result = [];
    if (buf.length >= i + 3) {
      const size = ARRAY_ELEMENT_SIZE[buf.readUInt8(i)];
      const count = buf.readUInt16LE(i + 1);
      i += 3;
      if (!size) {
        i = buf.length;
      } else {
        // 0xFFFF marks an invalid array
        for (let n = 0; count !== 0xFFFF && n < count && buf.length >= i + size; n++) {
          result.push(size === 1 ? buf.readUInt8(i) : buf.readUInt16LE(i));
          i += size;
        }
      }
    } else {
      i = buf.length;
    }
    return returnLength ? { result, length: i - start } : result;
  },
);

/**
 * Open-window state of the TP-WGZBA from attribute 0x6030, as decoded by
 * zigbee-herdsman-converters (tpWgzbaHvacNotification): bytes
 * [0x00, length >= 1, state], state 0x01 = open window detected.
 * Returns true/false, or null for any other message.
 */
function parseWindowNotification(value) {
  if (!Array.isArray(value) || value.length < 3 || value[0] !== 0x00 || value[1] < 1) return null;
  return value[2] === 0x01;
}

module.exports = {
  ELEMENT, struct, array, parseWindowNotification,
};
