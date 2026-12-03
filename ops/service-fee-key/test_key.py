"""Offline checks for the service fee key's gcloud plan."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from key import DEPLOY_ROLES, SIGNER_ROLES, commands, version_name  # noqa: E402

SIGNER = 'user:signer@example.org'
DEPLOY = 'serviceAccount:qsb-deploy@qsb-app.iam.gserviceaccount.com'


def bindings(plan):
    out = set()
    for c in plan:
        if c[3] == 'add-iam-policy-binding':
            out.add((c[c.index('--member') + 1], c[c.index('--role') + 1]))
    return out


class ServiceFeeKey(unittest.TestCase):
    def test_key_is_an_hsm_secp256k1_signing_key(self):
        create = [c for c in commands('qsb-app', 'europe-west2', [SIGNER]) if c[2:4] == ['keys', 'create']]
        self.assertEqual(len(create), 1)
        c = create[0]
        for flag, value in [('--purpose', 'asymmetric-signing'), ('--default-algorithm', 'ec-sign-secp256k1-sha256'),
                            ('--protection-level', 'hsm'), ('--keyring', 'qsb'), ('--location', 'europe-west2'),
                            ('--project', 'qsb-app'), ('--destroy-scheduled-duration', '120d')]:
            self.assertEqual(c[c.index(flag) + 1], value, flag)
        self.assertEqual(c[4], 'service-fee')

    def test_only_named_signers_sign_and_the_deployer_only_reads(self):
        plan = commands('qsb-app', 'europe-west2', [SIGNER, SIGNER, 'user:second@example.org'])
        got = bindings(plan)
        self.assertEqual({m for m, r in got if r == 'roles/cloudkms.signer'}, {SIGNER, 'user:second@example.org'})
        self.assertEqual({r for m, r in got if m == DEPLOY}, set(DEPLOY_ROLES))
        self.assertEqual({r for m, r in got if m == DEPLOY.replace('qsb-deploy', 'qsb-plan')}, set(DEPLOY_ROLES))
        self.assertNotIn('roles/cloudkms.signer', DEPLOY_ROLES)
        self.assertEqual({r for m, r in got if m == SIGNER}, set(SIGNER_ROLES))
        # No admin, owner or signerVerifier grant, and every binding is unconditional and on the key.
        self.assertFalse({r for _, r in got} - set(SIGNER_ROLES) - set(DEPLOY_ROLES))
        for c in plan:
            if c[3] == 'add-iam-policy-binding':
                self.assertEqual(c[c.index('--condition') + 1], 'None')
                self.assertEqual(c[1:5], ['kms', 'keys', 'add-iam-policy-binding', 'service-fee'])

    def test_key_ring_is_created_only_when_absent(self):
        self.assertEqual(commands('qsb-app', 'europe-west2', [SIGNER])[0][2:5], ['keyrings', 'create', 'qsb'])
        self.assertFalse([c for c in commands('qsb-app', 'europe-west2', [SIGNER], create_key_ring=False)
                          if c[2] == 'keyrings'])

    def test_refuses_missing_or_non_user_signers(self):
        for signers in ([], ['serviceAccount:x@qsb-app.iam.gserviceaccount.com'], ['group:ops@example.org'],
                        ['allUsers'], ['domain:example.org'], ['signer@example.org']):
            with self.assertRaises(SystemExit, msg=signers):
                commands('qsb-app', 'europe-west2', signers)

    def test_refuses_malformed_project_or_region(self):
        for project, region in [('QSB', 'europe-west2'), ('qsb-app', 'eu-west-2'), ('qsb-app', '')]:
            with self.assertRaises(SystemExit):
                commands(project, region, [SIGNER])

    def test_version_name_is_what_terraform_reads(self):
        self.assertEqual(version_name('qsb-app', 'europe-west2'),
                         'projects/qsb-app/locations/europe-west2/keyRings/qsb/cryptoKeys/service-fee/cryptoKeyVersions/1')


if __name__ == '__main__':
    unittest.main()
