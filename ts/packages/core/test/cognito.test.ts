import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { srpStart, srpRespond, cognitoTimestamp, authenticate, modPow } from "../src/cognito";
import { fakePlatform } from "./fake";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "cognito.json"), "utf8"));
const POOL = "us-east-1_OOZAsx4CY";

test("Cognito SRP answers match pycognito's exactly", async () => {
  for (const c of fx) {
    const st = srpStart(BigInt("0x" + c.a));
    assert.equal(st.A.toString(16), c.A);
    assert.deepEqual(await srpRespond(POOL, c.password, st, c.params, c.user, c.timestamp), c.response);
  }
});

test("Cognito timestamps: UTC, no leading zero on the day", () => {
  assert.equal(cognitoTimestamp(new Date(Date.UTC(2026, 10, 3, 4, 5, 6))), "Tue Nov 3 04:05:06 UTC 2026");
  assert.equal(cognitoTimestamp(new Date(Date.UTC(2026, 11, 30, 23, 59, 9))), "Wed Dec 30 23:59:09 UTC 2026");
});

test("a full Cognito sign-in against a simulated Cognito that checks the password proof", async () => {
  // the server side of SRP, written independently of the client code
  const N = BigInt("0xFFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F14374FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7EDEE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF0598DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3BE39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF6955817183995497CEA956AE515D2261898FA051015728E5A8AAAC42DAD33170D04507A33A85521ABDF1CBA64ECFB850458DBEF0A8AEA71575D060C7DB3970F85A6E1E4C7ABF5AE8CDB0933D71E8C94E04A25619DCEE3D2261AD2EE6BF12FFA06D98A0864D87602733EC86A64521F2B18177B200CBBE117577A615D6C770988C0BAD946E208E24FA074E5AB3143DB5BFCE0FD108E4B82D120A93AD2CAFFFFFFFFFFFFFFFF");
  const { createHash, createHmac } = await import("node:crypto");
  const pad = (h: string) => (h.length % 2 ? "0" + h : "89abcdef".includes(h[0]) ? "00" + h : h);
  const H = (hex: string) => createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");
  const salt = "5ca1ab1e0123456789", userId = "11111111-2222", password = "correct horse";
  const x = BigInt("0x" + H(pad(salt) + createHash("sha256").update(`OOZAsx4CY${userId}:${password}`).digest("hex")));
  const v = modPow(2n, x, N), b = 0x1234567890abcdefn ** 20n % N;
  const k = BigInt("0x" + H("00" + N.toString(16).toUpperCase() + "02"));
  const B = (k * v + modPow(2n, b, N)) % N;
  let A = 0n;
  const f = fakePlatform([
    (r) => {
      const body = JSON.parse(r.body!);
      if (r.headers!["X-Amz-Target"].endsWith("InitiateAuth")) {
        A = BigInt("0x" + body.AuthParameters.SRP_A);
        return { text: JSON.stringify({ ChallengeName: "PASSWORD_VERIFIER", ChallengeParameters: { USER_ID_FOR_SRP: userId,
          SALT: salt, SRP_B: B.toString(16), SECRET_BLOCK: Buffer.from("secret!").toString("base64"), USERNAME: "chris" } }) };
      }
      const u = BigInt("0x" + H(pad(A.toString(16)) + pad(B.toString(16))));
      const S = modPow(A * modPow(v, u, N), b, N);
      const prk = createHmac("sha256", Buffer.from(pad(u.toString(16)), "hex")).update(Buffer.from(pad(S.toString(16)), "hex")).digest();
      const key = createHmac("sha256", prk).update(Buffer.concat([Buffer.from("Caldera Derived Key"), Buffer.from([1])])).digest().subarray(0, 16);
      const cr = body.ChallengeResponses;
      const want = createHmac("sha256", key).update(Buffer.concat([Buffer.from("OOZAsx4CY"), Buffer.from(userId),
        Buffer.from("secret!"), Buffer.from(cr.TIMESTAMP)])).digest("base64");
      if (cr.PASSWORD_CLAIM_SIGNATURE !== want)
        return { status: 400, text: JSON.stringify({ __type: "NotAuthorizedException", message: "Incorrect username or password." }) };
      return { text: JSON.stringify({ AuthenticationResult: { IdToken: "id.tok.en", AccessToken: "acc", RefreshToken: "ref" } }) };
    },
  ]);
  const pool = { poolId: POOL, clientId: "c", region: "us-east-1" };
  assert.deepEqual(await authenticate(f.platform.http, pool, "chris", password), { IdToken: "id.tok.en", AccessToken: "acc", RefreshToken: "ref" });
  await assert.rejects(authenticate(f.platform.http, pool, "chris", "wrong"), /NotAuthorizedException.*Incorrect username or password/);
});
