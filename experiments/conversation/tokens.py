import importlib.metadata
import json
import math
import sys

import tiktoken


names = ['cl100k_base', 'o200k_base']
encoders = [tiktoken.get_encoding(name) for name in names]
limit = 128000 - 16384 - 4096


def pack(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'))


def count(text):
    return [len(enc.encode_ordinary(text)) for enc in encoders]


def units(text):
    return len(text.encode('utf-16-le')) // 2


def excerpt(text):
    return text[:120] + '\n（回答中段已省略，缺少依据时请核对原文。）\n' + text[-120:]


def measure(row, baseline):
    raw = row['raw']
    payload = json.loads(raw)
    assert pack(payload) == raw
    messages = payload['messages']
    at = 1 if row['background'] else 41
    assert messages[at]['role'] == 'user'
    assert (payload.get('max_tokens') or payload.get('max_completion_tokens')) == 16384
    tokens = count(raw)
    length = units(raw)
    size = len(raw.encode())
    estimates = [math.ceil(length / 3.5), math.ceil(size / 3), size]
    tools = sum(units(m['content']) for m in messages if m['role'] == 'tool')
    if not baseline:
        assert tools <= 48000
    result = [row['step'], length, size, tools, *tokens, *estimates]
    if baseline:
        return result
    fixed = [messages[0], *messages[at:]]
    original = pack(fixed)
    before = [m['content'] for m in messages[2:at:2]]
    after = tokens
    changed = 0
    if max(tokens) > limit:
        for index in range(2, at, 2):
            assert messages[index]['role'] == 'assistant'
            messages[index]['content'] = excerpt(messages[index]['content'])
            changed += 1
            after = count(pack(payload))
            if max(after) <= limit:
                break
    assert pack([messages[0], *messages[at:]]) == original
    for i, text in enumerate(before):
        assert messages[2 * i + 2]['content'] == (excerpt(text) if i < changed else text)
        assert messages[2 * i + 1]['content'].endswith(f'约束{i}只留草稿')
    return [*result, changed, *after]


def analyze(path, baseline):
    groups = {}
    with open(path, encoding='utf-8') as stream:
        for line in stream:
            row = json.loads(line)
            key = ('task/' if row['background'] else 'chat/') + row['mode']
            group = groups.setdefault(key, {'rows': []})
            assert row['step'] == len(group['rows'])
            if row['step'] == 7:
                value = json.loads(row['raw'])
                messages = value['messages']
                at = 1 if row['background'] else 41
                parts = {
                    'systemWithMemory': messages[0], 'history': messages[1:at], 'prompt': messages[at],
                    'definitions': value['tools'], 'calls': messages[at + 1::2], 'results': messages[at + 2::2],
                }
                group['lastParts'] = {name: count(pack(part)) for name, part in parts.items()}
            group['rows'].append(measure(row, baseline))
    assert len(groups) == 11 and all(len(group['rows']) == 8 for group in groups.values())
    return groups


report = {
    'version': importlib.metadata.version('tiktoken'), 'encodings': names, 'reference': limit,
    'columns': ['step', 'units', 'bytes', 'toolUnits', *names, 'unitsDiv3.5', 'bytesDiv3', 'bytesUpper'],
    'candidateColumns': ['changed', 'clAfter', 'oAfter'],
    'before': analyze(sys.argv[1], True), 'after': analyze(sys.argv[2], False),
}
print(json.dumps(report, ensure_ascii=False, indent=2))
