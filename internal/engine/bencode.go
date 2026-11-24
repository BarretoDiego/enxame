package engine

import (
	"bytes"
	"errors"
	"fmt"
	"sort"
	"strconv"
)

// BencodeDecode parses BEP 3 bencoded bytes into Go native values:
// - int64 for integers
// - string for byte strings
// - []any for lists
// - map[string]any for dictionaries
func BencodeDecode(data []byte) (any, error) {
	val, next, err := bdecodeValue(data, 0)
	if err != nil {
		return nil, err
	}
	if next != len(data) {
		return nil, fmt.Errorf("bencode: trailing %d bytes", len(data)-next)
	}
	return val, nil
}

// BencodeExtractDictKeyRaw returns the exact raw bencoded bytes of top-level dictionary key
// (essential for computing canonical SHA-1 BitTorrent infohashes without re-encoding drift).
func BencodeExtractDictKeyRaw(data []byte, targetKey string) ([]byte, error) {
	if len(data) == 0 || data[0] != 'd' {
		return nil, errors.New("bencode: root is not a dictionary")
	}
	pos := 1
	for pos < len(data) && data[pos] != 'e' {
		kVal, next, err := bdecodeString(data, pos)
		if err != nil {
			return nil, err
		}
		pos = next
		valStart := pos
		_, valEnd, err := bdecodeValue(data, pos)
		if err != nil {
			return nil, err
		}
		if kVal == targetKey {
			out := make([]byte, valEnd-valStart)
			copy(out, data[valStart:valEnd])
			return out, nil
		}
		pos = valEnd
	}
	return nil, fmt.Errorf("bencode: key %q not found", targetKey)
}

func bdecodeValue(data []byte, pos int) (any, int, error) {
	if pos >= len(data) {
		return nil, pos, errors.New("bencode: unexpected EOF")
	}
	switch data[pos] {
	case 'i':
		end := bytes.IndexByte(data[pos+1:], 'e')
		if end < 0 {
			return nil, pos, errors.New("bencode: unterminated integer")
		}
		numStr := string(data[pos+1 : pos+1+end])
		v, err := strconv.ParseInt(numStr, 10, 64)
		if err != nil {
			return nil, pos, fmt.Errorf("bencode: invalid integer %q: %w", numStr, err)
		}
		return v, pos + 1 + end + 1, nil

	case 'l':
		pos++
		list := make([]any, 0)
		for pos < len(data) && data[pos] != 'e' {
			item, next, err := bdecodeValue(data, pos)
			if err != nil {
				return nil, pos, err
			}
			list = append(list, item)
			pos = next
		}
		if pos >= len(data) {
			return nil, pos, errors.New("bencode: unterminated list")
		}
		return list, pos + 1, nil

	case 'd':
		pos++
		dict := make(map[string]any)
		for pos < len(data) && data[pos] != 'e' {
			k, next, err := bdecodeString(data, pos)
			if err != nil {
				return nil, pos, err
			}
			v, next2, err := bdecodeValue(data, next)
			if err != nil {
				return nil, next, err
			}
			dict[k] = v
			pos = next2
		}
		if pos >= len(data) {
			return nil, pos, errors.New("bencode: unterminated dict")
		}
		return dict, pos + 1, nil

	default:
		if data[pos] >= '0' && data[pos] <= '9' {
			return bdecodeString(data, pos)
		}
		return nil, pos, fmt.Errorf("bencode: unexpected token %q at offset %d", data[pos], pos)
	}
}

func bdecodeString(data []byte, pos int) (string, int, error) {
	colon := bytes.IndexByte(data[pos:], ':')
	if colon <= 0 {
		return "", pos, fmt.Errorf("bencode: invalid string length at offset %d", pos)
	}
	length, err := strconv.Atoi(string(data[pos : pos+colon]))
	if err != nil || length < 0 {
		return "", pos, fmt.Errorf("bencode: invalid string length at offset %d", pos)
	}
	start := pos + colon + 1
	end := start + length
	if end > len(data) {
		return "", pos, errors.New("bencode: string extends past EOF")
	}
	return string(data[start:end]), end, nil
}

// BencodeEncode serializes Go values (int, int64, string, []byte, []any, map[string]any) into BEP 3 bencode.
func BencodeEncode(v any) ([]byte, error) {
	var buf bytes.Buffer
	if err := bencodeWrite(&buf, v); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func bencodeWrite(buf *bytes.Buffer, v any) error {
	switch x := v.(type) {
	case int:
		fmt.Fprintf(buf, "i%de", x)
	case int64:
		fmt.Fprintf(buf, "i%de", x)
	case uint64:
		fmt.Fprintf(buf, "i%de", x)
	case string:
		fmt.Fprintf(buf, "%d:%s", len(x), x)
	case []byte:
		fmt.Fprintf(buf, "%d:", len(x))
		buf.Write(x)
	case []any:
		buf.WriteByte('l')
		for _, item := range x {
			if err := bencodeWrite(buf, item); err != nil {
				return err
			}
		}
		buf.WriteByte('e')
	case []string:
		buf.WriteByte('l')
		for _, item := range x {
			fmt.Fprintf(buf, "%d:%s", len(item), item)
		}
		buf.WriteByte('e')
	case map[string]any:
		buf.WriteByte('d')
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			fmt.Fprintf(buf, "%d:%s", len(k), k)
			if err := bencodeWrite(buf, x[k]); err != nil {
				return err
			}
		}
		buf.WriteByte('e')
	default:
		return fmt.Errorf("bencode: unsupported type %T", v)
	}
	return nil
}
