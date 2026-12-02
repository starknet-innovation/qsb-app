"""The pinned Config A generator the browser and SDK ship (public/qsb), without GPU cost."""
from pathlib import Path
import sys
import unittest
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'public/qsb'))


class GeneratorTests(unittest.TestCase):
    def test_der_syntax_is_not_enough_for_a_puzzle(self):
        from secp256k1 import encode_der_sig, is_valid_der_sig, is_recoverable_der_sig, ecdsa_recover, ecdsa_verify, N
        for r, scalar in ((0, 1), (1, 0), (N, 1), (1, N)):
            encoded = encode_der_sig(r, scalar)
            self.assertTrue(is_valid_der_sig(encoded))
            self.assertFalse(is_recoverable_der_sig(encoded))
        good = next(r for r in range(1, 100) if is_recoverable_der_sig(encode_der_sig(r, 1)))
        bad = next(r for r in range(1, 100) if not is_recoverable_der_sig(encode_der_sig(r, 1)))
        self.assertTrue(is_valid_der_sig(encode_der_sig(bad, 1)))
        point = ecdsa_recover(good, 1, 123456, 0)
        self.assertTrue(ecdsa_verify(point, 123456, good, 1))
        self.assertFalse(is_recoverable_der_sig(b""))


if __name__ == '__main__': unittest.main()
