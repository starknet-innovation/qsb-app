// Runs a locking script on a given initial stack with Bitcoin Core's own EvalScript, under the
// mainnet consensus script flags. Signatures are checked by an oracle that accepts any non-empty
// signature for any valid public key (a forger who can break ECDSA); everything else - stack
// semantics, DER checks, hashes, NULLDUMMY, limits - is Core's.
// Input lines: "<script hex> <item hex|-> <item hex|-> ..." ('-' is an empty item).
// Output per line: "OK <truthy 0|1>" or "ERR <token index> <error code> <error text>".
#include <script/interpreter.h>
#include <script/script.h>
#include <script/script_error.h>
#include <pubkey.h>
#include <util/strencodings.h>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

// Core's CastToBool (interpreter.cpp, file-local there).
static bool Truthy(const std::vector<unsigned char>& v) {
  for (size_t i = 0; i < v.size(); i++)
    if (v[i] != 0) return !(i == v.size() - 1 && v[i] == 0x80);
  return false;
}

class OracleChecker : public BaseSignatureChecker {
public:
  bool CheckECDSASignature(const std::vector<unsigned char>& sig, const std::vector<unsigned char>& pk,
                           const CScript&, SigVersion) const override {
    if (sig.empty()) return false;
    CPubKey key(pk);
    return key.IsFullyValid();
  }
};

static const unsigned int FLAGS = SCRIPT_VERIFY_P2SH | SCRIPT_VERIFY_DERSIG | SCRIPT_VERIFY_NULLDUMMY |
  SCRIPT_VERIFY_CHECKLOCKTIMEVERIFY | SCRIPT_VERIFY_CHECKSEQUENCEVERIFY | SCRIPT_VERIFY_WITNESS |
  SCRIPT_VERIFY_TAPROOT;

int main() {
  std::string line;
  OracleChecker checker;
  while (std::getline(std::cin, line)) {
    std::istringstream in(line);
    std::string sh, ih;
    in >> sh;
    auto sb = ParseHex(sh);
    CScript script(sb.begin(), sb.end());
    std::vector<std::vector<unsigned char>> init;
    while (in >> ih) init.push_back(ih == "-" ? std::vector<unsigned char>() : ParseHex(ih));
    // token boundaries
    std::vector<size_t> ends;
    {
      CScript::const_iterator pc = script.begin();
      opcodetype op; std::vector<unsigned char> d;
      while (pc < script.end()) { if (!script.GetOp(pc, op, d)) break; ends.push_back(pc - script.begin()); }
    }
    auto run = [&](size_t ntok, ScriptError& err, std::vector<std::vector<unsigned char>>& st) {
      CScript pre(script.begin(), script.begin() + (ntok ? ends[ntok - 1] : 0));
      st = init;
      return EvalScript(st, pre, FLAGS, checker, SigVersion::BASE, &err);
    };
    ScriptError err; std::vector<std::vector<unsigned char>> st = init;
    // the verdict runs the whole script; prefixes only locate a failure
    if (EvalScript(st, script, FLAGS, checker, SigVersion::BASE, &err)) {
      bool truthy = !st.empty() && Truthy(st.back());
      std::cout << "OK " << (truthy ? 1 : 0) << "\n";
      continue;
    }
    // smallest prefix that fails: its last token is where Core stopped
    size_t lo = 0, hi = ends.size();
    while (lo + 1 < hi) {
      size_t mid = (lo + hi) / 2;
      ScriptError e2; std::vector<std::vector<unsigned char>> s2;
      if (run(mid, e2, s2)) lo = mid; else hi = mid;
    }
    std::cout << "ERR " << (hi - 1) << " " << int(err) << " " << ScriptErrorString(err) << "\n";
  }
}
