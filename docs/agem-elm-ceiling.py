"""Establish the learnability ceiling for AGEM claim-kind classification.

A faithful-enough ELM replication (bag-of-words -> random projection -> relu ->
ridge readout). This measures whether the TASK is learnable, not the quality of
the astermind-elm implementation.
"""

import json
import collections
import math
import random

random.seed(11)

data = [x for x in json.load(open("/tmp/claimkind.json")) if x["label"] != "dissociation"]
n = int(len(data) * 0.7)
train, test = data[:n], data[n:]

vocab = sorted({w for x in train for w in x["text"].lower().split()})
vidx = {w: i for i, w in enumerate(vocab)}
labels = sorted({x["label"] for x in data})
lidx = {l: i for i, l in enumerate(labels)}
D, H, C = len(vocab), 384, len(labels)

W = [[random.gauss(0, 1) / math.sqrt(D) for _ in range(H)] for _ in range(D)]
b = [random.gauss(0, 0.1) for _ in range(H)]


def feats(text: str) -> list[float]:
    v = [0.0] * D
    for w in text.lower().split():
        if w in vidx:
            v[vidx[w]] += 1.0
    nrm = math.sqrt(sum(t * t for t in v)) or 1.0
    return [t / nrm for t in v]


def hidden(text: str) -> list[float]:
    v = feats(text)
    out = []
    for j in range(H):
        s = b[j]
        for i, t in enumerate(v):
            if t:
                s += t * W[i][j]
        out.append(max(0.0, s))
    return out


Hm = [hidden(x["text"]) for x in train]
Y = [[1.0 if lidx[x["label"]] == c else 0.0 for c in range(C)] for x in train]

lam = 1e-2
HtH = [[sum(Hm[k][i] * Hm[k][j] for k in range(len(Hm))) + (lam if i == j else 0.0)
        for j in range(H)] for i in range(H)]
HtY = [[sum(Hm[k][i] * Y[k][c] for k in range(len(Hm))) for c in range(C)]
       for i in range(H)]

# Gaussian elimination
A = [HtH[i][:] + HtY[i][:] for i in range(H)]
for col in range(H):
    p = max(range(col, H), key=lambda r: abs(A[r][col]))
    A[col], A[p] = A[p], A[col]
    pv = A[col][col] or 1e-12
    for r in range(H):
        if r != col and A[r][col]:
            f = A[r][col] / pv
            for cc in range(col, H + C):
                A[r][cc] -= f * A[col][cc]
Beta = [[A[i][H + c] / (A[i][i] or 1e-12) for c in range(C)] for i in range(H)]


def predict(text: str) -> str:
    h = hidden(text)
    scores = [sum(h[i] * Beta[i][c] for i in range(H)) for c in range(C)]
    return labels[max(range(C), key=lambda c: scores[c])]


correct = sum(predict(x["text"]) == x["label"] for x in test)
acc = correct / len(test)
maj = collections.Counter(x["label"] for x in test).most_common(1)[0][1] / len(test)

print(f"train {len(train)}  test {len(test)}  classes {C}  vocab {D}")
print(f"majority-class baseline : {maj:.1%}")
print(f"ELM (local replication) : {acc:.1%}  ({correct}/{len(test)})")
print()

cm = collections.Counter()
for x in test:
    cm[(x["label"], predict(x["text"]))] += 1
print("confusion (true -> pred):")
print("            " + "".join(f"{l[:9]:>11}" for l in labels))
for t in labels:
    print(f"{t[:11]:11} " + "".join(f"{cm[(t, p)]:>11}" for p in labels))

print()
print("--- label-noise ceiling ---")
byt = collections.defaultdict(set)
for x in data:
    byt[" ".join(sorted(x["text"].lower().split()))].add(x["label"])
conflicted = sum(1 for v in byt.values() if len(v) > 1)
affected = sum(
    1 for x in data
    if len(byt[" ".join(sorted(x["text"].lower().split()))]) > 1
)
print(f"bag-identical texts with conflicting labels : {conflicted}")
print(f"examples sitting in a conflicted group      : {affected}/{len(data)} "
      f"({affected / len(data):.1%})")
print(f"=> upper bound on any classifier            : ~{1 - affected / len(data) / 2:.1%}")
