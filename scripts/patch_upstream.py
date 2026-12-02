"""Explicit, reviewable corrections on top of the pinned upstream source."""
from pathlib import Path

def apply(root: Path):
    pipeline = root / 'config_a/pipeline/qsb_pipeline.py'
    text = pipeline.read_text()
    old = "    r1_sub = builder.build_round_script(0, h2b(state['round_sigs'][0]['sig']))\n    r2_sub = builder.build_round_script(1, h2b(state['round_sigs'][1]['sig']))"
    new = """    # QSB app patch: reproduce build_full_script's shared stack model.
    # Standalone round scripts omit the other round's live witness state.
    from bitcoin_tx import _StackModel
    model = _StackModel()
    builder._seed_witness(model, 1)
    builder._seed_witness(model, 0)
    model.push(('pin_kp',)); model.push(('pin_kn',))
    builder._model_pinning(model)
    r1_sub, _ = builder._emit_round(model, 0, h2b(state['round_sigs'][0]['sig']), builder._canonical_subset(0))
    r2_sub, _ = builder._emit_round(model, 1, h2b(state['round_sigs'][1]['sig']), builder._canonical_subset(1))"""
    if old in text:
        text = text.replace(old, new, 1)
        pipeline.write_text(text)
    elif new not in text:
        raise RuntimeError('Upstream exporter changed; re-review the layout patch')

    # DER syntax alone does not imply a recoverable ECDSA puzzle signature.
    curve = root / 'config_a/pipeline/secp256k1.py'
    curve_text = curve.read_text()
    helper = """def is_recoverable_der_sig(data):
    # QSB app: reject zero/out-of-range scalars and non-curve r values.
    if not is_valid_der_sig(data):
        return False
    size = data[3]
    r = int.from_bytes(data[4:4 + size], 'big')
    offset = 4 + size
    s = int.from_bytes(data[offset + 2:offset + 2 + data[offset + 1]], 'big')
    if not (1 <= r < N and 1 <= s < N):
        return False
    for x in (r, r + N):
        if x < P:
            y2 = (pow(x, 3, P) + 7) % P
            if pow(y2, (P - 1) // 2, P) == 1:
                return True
    return False


"""
    if 'def is_recoverable_der_sig(' not in curve_text:
        curve_text = curve_text.replace('def is_valid_der_sig(data):', helper + 'def is_valid_der_sig(data):', 1)
        curve.write_text(curve_text)
    text = pipeline.read_text()
    if 'is_recoverable_der_sig' not in text:
        text = text.replace('encode_der_sig, is_valid_der_sig, modinv', 'encode_der_sig, is_valid_der_sig, is_recoverable_der_sig, modinv', 1)
        start, end = text.index('def puzzle_hash('), text.index('\n\ndef ', text.index('def puzzle_hash('))
        text = text[:start] + text[start:end].replace('is_valid_der_sig(', 'is_recoverable_der_sig(') + text[end:]
        pipeline.write_text(text)


if __name__ == '__main__':
    apply(Path(__file__).resolve().parents[1] / 'vendor/qsb')
