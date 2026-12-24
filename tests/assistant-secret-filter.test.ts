// biome-ignore-all lint/suspicious/noTemplateCurlyInString: fixtures intentionally contain ${...} placeholders
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  closesPrivateKey,
  containsSecret,
  FILTER_VERSION,
  fileKind,
  fileVerdict,
  filterFile,
  filterPatch,
  isSeedSqlPath,
  isWithheldPath,
  opensPrivateKey,
  privateKeyTail,
  REDACTED_LINE,
  redactKeepingLines,
  redactSecretLines,
} from "@/lib/assistant/secret-filter";

describe("isWithheldPath", () => {
  it.each([
    "backend/.env",
    ".env",
    "a/b/.ENV",
    ".env.production",
    ".env.local",
    "deploy/keys/server.pem",
    "deploy/KEY.PEM",
    "src/main/resources/keystore.jks",
    "x/app.key",
    "x/a.p12",
    "x/a.pfx",
    "x/a.keystore",
    "home/.ssh/id_rsa",
    "home/.ssh/id_rsa.pub",
    "home/.ssh/id_ed25519",
    "vault/db.kdbx",
    "config/credentials.json",
    "config/Credentials",
    "config/secrets.yml",
    "infra/secrets/anything.txt",
    "infra/Secrets/deep/er/file.md",
    "backup/db.sql.gz",
    "backup/db.dump",
    "backup/db.bak",
    ".git/config",
    "sub/.git/HEAD",
    "node_modules/x/index.js",
    "web/node_modules/x/index.js",
    "a\\b\\.env",
    ".envrc",
    "app/.envrc",
    "config/credentials.yml",
    "docs/secrets.md",
    "./backend/.env",
  ])("withholds %s", (p) => {
    expect(isWithheldPath(p)).toBe(true);
  });

  it.each([
    "src/main/java/Iuran.java",
    "docs/MEMBERSHIP_API_KSTP.md",
    ".env.example",
    ".env.sample",
    "a/.env.template",
    "config/application-prod.yml",
    "config/application-test.properties",
    "config/application.yaml",
    "src/environment.ts",
    "src/keyboard.ts",
    "src/monkey.ts",
    "db/seed/data.sql",
    ".github/workflows/ci.yml",
    "docs/gitignore.md",
    "src/secret-filter.ts.md",
    "src/main/java/CredentialsService.java",
    "src/services/secrets.service.ts",
    "app/credentials.py",
  ])("does not withhold by path %s", (p) => {
    expect(isWithheldPath(p)).toBe(false);
  });
});

describe("containsSecret", () => {
  it.each([
    "spring.datasource.password=Sup3rS3cret!",
    "password: hunter2secret",
    'PASSWORD = "hunter2secret"',
    "api_key: abcdef123456",
    "API-KEY=abcdef123456",
    "client_secret: 'abcdef123456'",
    "token=abcdef123456",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIE",
    "-----BEGIN PRIVATE KEY-----",
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "-----BEGIN ENCRYPTED PRIVATE KEY-----",
    "aws=AKIAABCDEFGHIJKLMNOP",
    "ATATT3xFfGF0abcdefghijklmnopqrstuvwx=",
    "sk-ant-api03-abcdefghijklmnopqrst",
  ])("detects %s", (t) => {
    expect(containsSecret(t)).toBe(true);
  });

  it.each([
    "password: ${DB_PASSWORD}",
    'password: "${DB_PASSWORD}"',
    "spring.datasource.password=${DB_PASSWORD}",
    "DB_PASSWORD=${DB_PASSWORD}",
    "password=",
    "password: ab",
    "const x = 1;",
    "-----BEGIN PUBLIC KEY-----",
    "-----BEGIN CERTIFICATE-----",
    "AKIA123",
    "sk-ant-short",
    "",
  ])("ignores %j", (t) => {
    expect(containsSecret(t)).toBe(false);
  });

  it("scans large inputs quickly (no catastrophic backtracking)", () => {
    const big = `password${" ".repeat(200000)}x\n${"a".repeat(2_000_000)}`;
    const t = Date.now();
    containsSecret(big);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe("fileVerdict", () => {
  it("allows clean source", () => {
    expect(fileVerdict("src/main/java/Iuran.java", "class Iuran {}")).toBe(
      "allowed"
    );
  });

  it("allows .env.example with placeholders", () => {
    expect(fileVerdict(".env.example", "DB_PASSWORD=${DB_PASSWORD}")).toBe(
      "allowed"
    );
  });

  it("withholds .env.example holding a real secret", () => {
    expect(fileVerdict(".env.example", "DB_PASSWORD=hunter2secret")).toBe(
      "withheld"
    );
  });

  it("withholds .env regardless of content", () => {
    expect(fileVerdict("backend/.env", "A=1")).toBe("withheld");
  });

  it("decides application-<profile> files by content", () => {
    for (const p of ["prod", "test", "local", "kestrel"]) {
      const path = `config/application-${p}.yml`;
      expect(fileVerdict(path, "spring.datasource.password=Sup3rS3cret!")).toBe(
        "withheld"
      );
      expect(
        fileVerdict(path, "spring.datasource.password=${DB_PASSWORD}")
      ).toBe("allowed");
    }
    expect(
      fileVerdict("a/application-prod.properties", "password=Sup3rS3cret!")
    ).toBe("withheld");
  });

  it("withholds binary content (NUL in first 8 KiB)", () => {
    expect(fileVerdict("a/logo.png", `PNG\0data`)).toBe("withheld");
    expect(fileVerdict("a/ok.txt", `${"a".repeat(9000)}\0`)).toBe("allowed");
    expect(fileVerdict("a/ok.txt", `${"a".repeat(8191)}\0`)).toBe("withheld");
    expect(fileVerdict("a/ok.txt", `${"a".repeat(8192)}\0`)).toBe("allowed");
  });

  const MiB = 1024 * 1024;
  it.each([
    ["db/seed/data.sql", true],
    ["db/Seeds/nested/data.sql", true],
    ["db/seed-data.sql", true],
    ["db/migration/V1__seed_users.sql", true],
    ["db/seed/readme.md", false],
    ["db/migration/V1__init.sql", false],
  ])("seed heuristic %s over 1 MiB -> withheld=%s", (p, w) => {
    expect(fileVerdict(p, "INSERT INTO t VALUES (1);", MiB + 1)).toBe(
      w ? "withheld" : "allowed"
    );
  });

  it("allows seed SQL up to 1 MiB and defaults size to content length", () => {
    expect(fileVerdict("db/seed/data.sql", "x", MiB)).toBe("allowed");
    expect(fileVerdict("db/seed/data.sql", "x".repeat(MiB + 1))).toBe(
      "withheld"
    );
  });
});

describe("fileKind", () => {
  it.each([
    ["a/UserService.java", "code"],
    ["a/b.vue", "code"],
    ["a/b.MJS", "code"],
    ["a/application.yml", "config"],
    ["a/.env.example", "config"],
    ["a/.env", "config"],
    ["a/.npmrc", "config"],
    ["a/pom.xml", "config"],
    ["a/package.json", "config"],
    ["a/README.md", "other"],
    ["a/Dockerfile", "other"],
  ])("%s -> %s", (p, k) => {
    expect(fileKind(p)).toBe(k);
  });
});

describe("containsSecret in code", () => {
  it.each([
    'const JWT_SECRET = "abc123xyz"',
    'password = "Sup3rS3cret!"',
    'String dbPassword = "hunter2secret";',
    "apiKey: 'abcdef123456',",
    'password := "hunter2secret"',
    "const o = { token: 'abcdef123456' }",
    'client_secret="abcdef123456"',
  ])("detects %s", (t) => {
    expect(containsSecret(t, "code")).toBe(true);
  });

  it.each([
    "this.token = token;",
    "String password = request.getPassword();",
    "password: string;",
    "clientSecret: z.string(),",
    "apiKey: process.env.API_KEY,",
    "token: AuthService.getToken()",
    'const password = "${DB_PASSWORD}"',
    'const password = "$DB_PASSWORD"',
    'const password = "{{ password }}"',
    'const password = "<your-password>"',
    'token = "abc"',
    'if (password == "abcdefgh") {}',
    'const t = "tokenizer"',
    "password =\n  'abcdefgh'",
  ])("ignores %j", (t) => {
    expect(containsSecret(t, "code")).toBe(false);
  });

  it("still catches shape-based tokens and URL credentials in code", () => {
    expect(containsSecret("x = AKIAABCDEFGHIJKLMNOP", "code")).toBe(true);
    expect(containsSecret('u = "https://bob:pa55@host/x"', "code")).toBe(true);
  });
});

describe("containsSecret in config", () => {
  it.each([
    "POSTGRES_PASSWORD: root",
    "MYSQL_ROOT_PASSWORD=root",
    "password: admin",
    "secret-key: abcdef",
    "secretKey: abcdef",
    "access-key-id: abc",
    "private-key: abc",
    "//registry.npmjs.org/:_authToken=abc123",
    "_auth=dXNlcjpwYXNz",
    '{"password": "x12"}',
    '"password": "root"',
    "<password>root</password>",
    "<settings><token>abc123</token></settings>",
    "password=${DB_PASSWORD:changeme}",
    "password: ${DB_PASSWORD:-changeme}",
    "password={noop}secret",
    "password: {bcrypt}$2a$10$abc",
    "url=postgres://app:s3cret@db:5432/x",
    `ghp_${"a".repeat(36)}`,
    `github_pat_${"A".repeat(22)}`,
    "xoxb-1234567890-abcdef",
    `AIza${"a".repeat(35)}`,
  ])("detects %s", (t) => {
    expect(containsSecret(t, "config")).toBe(true);
  });

  it.each([
    "password: ${DB_PASSWORD}",
    "password: $DB_PASSWORD",
    "password: {{ .Values.password }}",
    "password: <your-password>",
    "password: ENC(abcdef123)",
    "password=${DB_PASSWORD:}",
    "password: ab",
    "password:\n  something",
    "<password>x</password>",
    "token: null",
    "url=postgres://app:${DB_PASS}@db:5432/x",
    "url=https://example.com/a:b@c",
    "//registry.npmjs.org/:_authToken=${NPM_TOKEN}",
    "tokenizer: whitespace",
    "passwordEncoder: bcrypt",
  ])("ignores %j", (t) => {
    expect(containsSecret(t, "config")).toBe(false);
  });
});

describe("fileVerdict by kind", () => {
  it("applies code rules to code files and config rules to config files", () => {
    const line = "token: AuthService.getToken()";
    expect(fileVerdict("src/App.vue", line)).toBe("allowed");
    expect(fileVerdict("src/app.yml", "password: admin")).toBe("withheld");
    expect(fileVerdict("src/Auth.java", "password: admin")).toBe("allowed");
    expect(fileVerdict("notes.txt", "password: admin")).toBe("withheld");
    expect(fileVerdict("docker-compose.yml", "POSTGRES_PASSWORD: root")).toBe(
      "withheld"
    );
  });
});

describe("labels and Spring XML properties (R8)", () => {
  it.each([
    ["locales/id.json", '{ "password": "Kata Sandi" }'],
    ["locales/en.json", '"token": "Token expired"'],
    ["src/locales/id.ts", "password: 'Kata sandi wajib diisi'"],
    ["src/Login.vue", "password: 'Password'"],
    ["src/Login.vue", 'token: "API key"'],
    ["src/a.ts", 'const secret = "api_key"'],
    ["src/environment.ts", "const x = 1"],
    ["a/.environment.ts", 'export const env = { name: "dev" }'],
    ["a/beans.xml", '<property name="dbPassword" value="${db.password}"/>'],
    ["a/beans.xml", '<property name="password" value="${db.password}"/>'],
    ["a/beans.xml", '<property name="password" value="ab"/>'],
    ["a/beans.xml", '<property name="passwordEncoder" value="bcrypt"/>'],
    ["a/beans.xml", '<property name="password" value="two words"/>'],
    ["a/app.yml", "password: 'Kata sandi wajib diisi'"],
  ])("allows %s: %s", (path, content) => {
    expect(fileVerdict(path, content)).toBe("allowed");
  });

  it.each([
    ["a/beans.xml", '<property name="password" value="s3cretPw"/>'],
    ["a/beans.xml", "<property name='jdbc.password' value='s3cretPw'/>"],
    ["a/beans.xml", '<property value="s3cretPw" name="password"/>'],
    ["a/beans.xml", '<property name="apiKey" value="abc123"/>'],
    ["a/beans.xml", '<property name="password" value="${db.pw:changeme}"/>'],
    ["src/a.ts", 'const pw = { password: "Sup3rS3cret!" }'],
  ])("withholds %s: %s", (path, content) => {
    expect(fileVerdict(path, content)).toBe("withheld");
  });

  it("classifies dotenv names strictly", () => {
    expect(fileKind("a/.environment.ts")).toBe("code");
    expect(fileKind("a/.env")).toBe("config");
    expect(fileKind("a/.env.local")).toBe("config");
    expect(fileKind("a/.envrc")).toBe("config");
  });
});

describe("redactSecretLines", () => {
  const body = [
    "MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun",
    "VTLw7onLRnrq0/IzW7yWR7QkrmBL7jTKEn5u+qKhbwKfBstIs+bMY2Zkp18gnTxK",
  ];

  it("replaces a whole RSA PEM block with one marker", () => {
    const text = [
      "Key used on SIT:",
      "-----BEGIN RSA PRIVATE KEY-----",
      ...body,
      "-----END RSA PRIVATE KEY-----",
      "Rotate it after the test.",
    ].join("\n");
    expect(redactSecretLines(text)).toEqual({
      text: `Key used on SIT:\n${REDACTED_LINE}\nRotate it after the test.`,
      redacted: 1,
    });
  });

  it("hides the rest of a key whose BEGIN is cut off, and nothing above", () => {
    const text = ["Build log:", ...body, "-----END RSA PRIVATE KEY-----", "ok"];
    expect(redactSecretLines(text.join("\n"))).toEqual({
      text: `Build log:\n${REDACTED_LINE}\nok`,
      redacted: 1,
    });
  });

  it.each([
    "\u001b[1mDB_PASSWORD\u001b[0m=hunter2hunter",
    '\u001b[34;1m"password"\u001b[0m: \u001b[32m"hunter2hunter"\u001b[0m',
    `ghp_${"a".repeat(18)}\u001b[0m${"a".repeat(18)}`,
    "\u001b]0;build\u0007password\u001b[0m: hunter2hunter",
    "password:\rhunter2hunter",
  ])("reads through terminal codes: %j", (line) => {
    expect(redactSecretLines(`a\n${line}\nb`).text).toBe(
      `a\n${REDACTED_LINE}\nb`
    );
  });

  it("keeps terminal codes on the lines it shows", () => {
    const text = "\u001b[32mBUILD SUCCESSFUL\u001b[0m in 12s\r\nok";
    expect(redactSecretLines(text)).toEqual({ text, redacted: 0 });
  });

  it("replaces a whole OpenSSH block with one marker", () => {
    const text = [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW",
      "QyNTUxOQAAACDvQ6dVHq6pW0m6l0RtZ9wq9X0Vh1z9Kj4Ff0AAAAAAAAAAAAAAAAAAAAAA",
      "-----END OPENSSH PRIVATE KEY-----",
      "done",
    ].join("\n");
    expect(redactSecretLines(text)).toEqual({
      text: `${REDACTED_LINE}\ndone`,
      redacted: 1,
    });
  });

  it("redacts to the end of the text when the END line is missing", () => {
    const text = [
      "see below",
      "-----BEGIN PRIVATE KEY-----",
      ...body,
      "(truncated by Jira)",
    ].join("\n");
    expect(redactSecretLines(text)).toEqual({
      text: `see below\n${REDACTED_LINE}`,
      redacted: 1,
    });
  });

  it("handles a key pasted on one line and keeps counting other secrets", () => {
    const text = [
      `-----BEGIN PRIVATE KEY-----${body[0]}-----END PRIVATE KEY-----`,
      "kept",
      "DB_PASSWORD=Sup3rS3cret!",
    ].join("\n");
    expect(redactSecretLines(text)).toEqual({
      text: `${REDACTED_LINE}\nkept\n${REDACTED_LINE}`,
      redacted: 2,
    });
  });

  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlLXg5";

  it.each([
    "Authorization: Bearer Zq25x9xAbCdEfGh",
    `curl -H 'Authorization: Bearer ${jwt}' https://api.example.com`,
    '{"headers": {"Authorization": "Basic YWRtaW46VGVzdDEyMyE="}}',
    `The session was ${jwt}, see above`,
    `"${jwt}"`,
    `GET /files?session=${jwt}`,
    "sshpass -p Test123! ssh qa@db.example.com",
    "mysqldump -u root -pTest123! acme",
    "docker login -u ci -p Test123! registry.example.com",
    "echo 'qa:Test123!' | sudo chpasswd",
    "CREATE USER qa IDENTIFIED BY 'Test123!'",
    "jdbc:oracle:thin:acme/Test123@db.example.com:1521/x",
    "redis://:Test123!@cache.example.com:6379",
    "curl -u qa:Test123! https://api.example.com",
    "sqlcmd -S db.example.com -U qa -P Test123!",
    "redis-cli -h cache.example.com -a Test123! ping",
    "redis-cli -a $PASS ping; redis-cli -a Test123! ping",
    '{"cmd":"mysql -u root -p\\"Test123!\\" acme"}',
    '{"cmd":"sshpass -p \\"Test123!\\" ssh qa@h"}',
    '{"cmd":["sshpass","-p","Test123!","ssh","h"]}',
    '{"sql":"ALTER USER qa IDENTIFIED BY \\"Test123!\\""}',
    'TC-01,"docker login -u ci -p ""Test123!"" registry.example.com",OK',
    'TC-01,"mysql -u root -p""Test123!"" acme",OK',
    "docker login -u ci -p Test123! registry, then ssh -p 2222 db",
    "docker login -u ci -p Test123! r & docker run -p 5000:5000 x",
    "docker login -p Test123! a then docker login -p <password> b",
    "mysql -u root -pTest123! a then mysql -u root -p<password> b",
    "mysql -h db -u root -prahasia acme",
    "sshpass -v -p Test123! ssh db.example.com",
    "docker login -u ci --password Test123! registry.example.com",
    "CREATE USER qa IDENTIFIED WITH mysql_native_password BY 'Test123!'",
    "alter user qa identified by Test123",
    'Authorization: Bearer "Zq25x9xAbCdEfGh"',
    "Authorization: Basic dXNlcjpwYXNz",
    "Authorization: Bearer -q25x9xAbCdEfGh",
    "Authorization: Bearer secret-123",
    "docker login mysql.example.com -u ci -p Test123!",
    "docker login -u mysql -p Test123! registry.example.com",
    "docker login -u docker -p Test123! registry.example.com",
    "mysql -h db -u docker -pTest123! acme",
    "sshpass -p mysql-Test9 ssh h",
    "sshpass -prahasia ssh h",
    "docker --config /x login -u ci -p Test123! registry.example.com",
    "docker.exe login -u ci -p Test123! registry.example.com",
    "az acr login -n registry -u ci -p Test123!",
    "cf login -u qa -p Test123!",
    "sudo -E mysql -uroot -pTest123!",
    "sudo -E sshpass -p Test123! ssh h",
    "sudo -S docker login -u ci -p Test123! r",
    "xargs -n1 mysql -uroot -pTest123!",
    "time -p mysql -uroot -pTest123!",
    "docker login -p 'rahasia' registry.example.com",
    "grant all on a.* to qa@h identified by 'rahasia'",
    "\u001b[1mAuthorization: Bearer\u001b[0m Zq25x9xAbCdEfGh",
  ])("hides a credential that only its shape gives away: %j", (line) => {
    expect(redactSecretLines(`a\n${line}\nb`)).toEqual({
      text: `a\n${REDACTED_LINE}\nb`,
      redacted: 1,
    });
  });

  it.each([
    "Authorization: Bearer <token>",
    "Authorization: Bearer $TOKEN",
    "The bearer authentication of the API",
    "Gaji basic 10.000.000 per bulan",
    "Gaji basic Rp10.000.000/bulan",
    "Gaji basic 10jt/bulan, atau basic 5000000/bulan",
    "Paket Basic 100GB/bulan",
    "Fund Basic DPLK2026",
    "Basic TC001/TC002",
    "Login -pastikan berhasil",
    "Halaman login -password salah, muncul error",
    "Setelah login jalankan mkdir -p /opt/app",
    "az login lalu kubectl logs -p mypod",
    "docker login ghcr.io, docker run -p 127.0.0.1:8080:80 app",
    "docker run --name mysql -p3306:3306 -d mysql:8",
    "Backup mysql -pastikan service jalan",
    "token_type=Bearer expires_in=3600",
    "Bearer authentication-v2",
    "Authorization: Bearer YOUR_TOKEN_1",
    "Authorization: Basic Authentication",
    "Obligasi bearer 10.000.000/lembar",
    "sshpass -p YOUR_PASSWORD ssh db.example.com",
    "mysql -u root -pXXXX acme",
    'Peserta identified by "CIF" number',
    "Create user identified by email",
    "docker login r, psql -p 5432 -h x",
    "docker ps, ssh login -p 2222 host",
    "Grant access to members identified by NIK123",
    "docker login --password flag is deprecated",
    'sshpass -p "$(cat pw)" ssh h',
    "mysql -u root -p$(cat x)",
    "Bearer Rp10.000.000",
    "Authorization menu: paket basic 10jt/bulan",
    "docker run -d --name mysql \\\n  -p3306:3306 \\\n  mysql:8",
    "Setelah login jalankan \\\n mkdir -p /opt/app",
    "ssh login \\\n -p 2222 host",
    "docker compose exec login \\\n -p 8080:80",
    "docker login \\\n -p YOUR_PASSWORD r",
    "Basic 2026-12-24T09:30",
    "sshpass -p [password] ssh qa@db.example.com",
    'sshpass -p "$PASS" ssh qa@db.example.com',
    "mysql -u root -p acme",
    "mysqldump -u root -p*** acme",
    "docker login -u ci -p {password} registry.example.com",
    "login as qa, then ssh -p 2222 db.example.com",
    "redis://:$PASS@cache.example.com:6379",
    "CREATE USER qa IDENTIFIED BY '<password>'",
    "docker login registry.example.com && docker run -p 8080:80 example/app",
    "curl -u user:password https://api.example.com",
    "docker run -u app:staff example/app",
    "Fixed in 9fb4d9d50cb4a78a772522d3819a44431b312fcc",
    "A JWT starts with eyJ and has the form eyJ... . eyJ... . signature",
    "eyJhbGciOiJIUzI1NiJ9 is only the header",
  ])("shows a placeholder or what only looks like one: %j", (line) => {
    expect(redactSecretLines(line)).toEqual({ text: line, redacted: 0 });
  });

  it("hides the password of a command that goes on over lines", () => {
    const text = "docker login -u ci \\\n  -p Test123! \\\n  r.example.com";
    expect(redactSecretLines(text).text).toBe(
      `docker login -u ci \\\n${REDACTED_LINE}\n  r.example.com`
    );
  });

  it("hides nothing of a wrapped command but its password's line", () => {
    const text = "x\nmysqldump \\\n -u root \\\n -pTest123! \\\n acme\ny";
    expect(redactKeepingLines(text).text).toBe(
      `x\nmysqldump \\\n -u root \\\n${REDACTED_LINE}\n acme\ny`
    );
  });

  it.each([
    ["eyJ", "eyJabcdefghijkl-"],
    ["dots", "eyJabcdefghijkl."],
    ["schemes", "Bearer "],
    ["commands", "mysql login sshpass -p "],
    ["brackets", "[<{"],
    ["addresses", "://a:"],
    ["pipes", "echo a| login "],
    ["statements", "identified by 'a "],
    ["logins", "docker login -p <a> "],
    ["words", "docker a b c "],
    ["wrapped lines", "mysql -p<a> \\\n"],
    ["wrapped passwords", "://:ab1@ \\\n"],
    ["wrapped logins", "docker login -p a1b2 \\\n"],
  ])("takes time in proportion to a long line: %s", (_name, part) => {
    const line = part.repeat(1_000_000 / part.length);
    const from = performance.now();
    redactSecretLines(line);
    expect(performance.now() - from).toBeLessThan(3000);
  });

  it("leaves normal text untouched", () => {
    const text =
      "Iuran dihitung dari gaji pokok.\n\nLihat BEGIN dan END di log -----\npassword policy: 12 chars";
    const result = redactSecretLines(text);
    expect(result.redacted).toBe(0);
    expect(result.text).toBe(text);
  });
});

describe("redactKeepingLines", () => {
  it("keeps the line count of a key block", () => {
    const lines = [
      "Key used on SIT:",
      "-----BEGIN PRIVATE KEY-----",
      "MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePz",
      "-----END PRIVATE KEY-----",
      "kept",
      "DB_PASSWORD=Sup3rS3cret!",
    ];
    expect(redactKeepingLines(lines.join("\n"))).toEqual({
      text: [
        "Key used on SIT:",
        ...Array(3).fill(REDACTED_LINE),
        "kept",
        REDACTED_LINE,
      ].join("\n"),
      redacted: 4,
    });
  });

  it("leaves normal text untouched", () => {
    const text = "password policy: 12 chars\r\nok\n";
    expect(redactKeepingLines(text)).toEqual({ text, redacted: 0 });
  });
});

describe("opensPrivateKey, closesPrivateKey and privateKeyTail", () => {
  const begin = "-----BEGIN PRIVATE KEY-----";
  const end = "-----END PRIVATE KEY-----";

  it.each([
    [begin, true, null],
    [`a\n${begin}\nMIIE`, true, null],
    ["\u001b[1m-----BEGIN \u001b[0mPRIVATE KEY-----", true, null],
    [`${begin}\nMIIE\n${end}`, false, null],
    [`${begin}MIIE${end}`, false, null],
    [`MIIE\n${end} b\nc`, false, `MIIE\n${end}`],
    [`${end}${begin}`, true, end],
    ["plain", false, null],
  ])("%j", (text, opens, tail) => {
    expect(opensPrivateKey(text)).toBe(opens);
    expect(closesPrivateKey(text)).toBe(text.includes("END"));
    expect(privateKeyTail(text)).toBe(tail);
  });
});

/** The filtered lines, or "withheld". */
function filtered(path: string, lines: string[]): string[] | "withheld" {
  const result = filterFile(path, lines.join("\n"));
  return result.verdict === "withheld" ? "withheld" : result.text.split("\n");
}

/** `lines` with those at `hidden` (0-based) replaced. */
const hiding = (lines: string[], hidden: number[]) =>
  lines.map((line, i) => (hidden.includes(i) ? REDACTED_LINE : line));

const HIT = "password: zz9zz9zz9";

/**
 * The lines at `hidden` must be hidden wherever the text turns up: next to
 * another credential, in a patch that adds it all, and in one that changes
 * only them. A clean file is checked by the caller, or not at all for what
 * only the strict pass finds.
 */
function expectHiddenEverywhere(
  path: string,
  lines: string[],
  hidden: number[]
): void {
  const shown = (text: string[], at: number[]) =>
    at.filter((i) => !text[i]?.endsWith(REDACTED_LINE));
  const patched = (patch: string[]) =>
    filterPatch(path, ["@@ -1,9 +1,9 @@", ...patch].join("\n"))
      .text.split("\n")
      .slice(1);

  const hit = filtered(path, [HIT, ...lines]).slice(1);
  expect(shown(hit as string[], hidden), "next to a hit").toEqual([]);

  const added = patched(lines.map((line) => `+${line}`));
  expect(shown(added, hidden), "added patch").toEqual([]);

  const changed: string[] = [];
  const changedAt: number[] = [];
  lines.forEach((line, i) => {
    if (hidden.includes(i)) {
      changedAt.push(changed.length, changed.length + 1);
      changed.push(`-${line.replace("hunter2", "hunter9")}`, `+${line}`);
    } else changed.push(` ${line}`);
  });
  expect(shown(patched(changed), changedAt), "changed patch").toEqual([]);
}

// Assembled at run time, so that no scanner reads them as real tokens.
const RANDOM_40 = ["q7RtZ2mK9xWb", "4LpV8sHd3NcY", "6JgF1aTe5UoQ", "0iXr"].join(
  ""
);
const COMMIT_40 = ["7b1e4a90c2d85f36", "a04e9d17b8c3", "5f62e0a9d471"].join("");
/** `line` repeated, each time one column deeper. */
const nested = (line: string, levels: number) =>
  Array.from({ length: levels }, (_, i) => " ".repeat(i) + line).join("\n");
const KEY_BODY = ["MIIEowIBAAKCAQEAu1SU1LfVLPHC", "ozMxH2Mo4lgOEePzNm0t"].join(
  ""
);
const BEGIN_KEY = `-----BEGIN RSA ${"PRIVATE"} KEY-----`;
const END_KEY = `-----END RSA ${"PRIVATE"} KEY-----`;

describe("filterFile: credential lines per format", () => {
  it.each<[string, string[], number[]]>([
    [
      "config/application.yml",
      [
        "spring:",
        "  datasource:",
        "    url: jdbc:postgresql://db.example.com:5432/acme",
        "    username: acme_app",
        "    password: hunter2hunter2",
        "  jpa:",
        "    show-sql: false",
      ],
      [4],
    ],
    [
      "config/application.properties",
      [
        "server.port=8080",
        "spring.datasource.password=hunter2hunter2",
        "spring.datasource.username=acme_app",
      ],
      [1],
    ],
    [
      "beans.xml",
      [
        "<beans>",
        '  <property name="username" value="acme_app"/>',
        '  <property name="password" value="hunter2hunter2"/>',
        "</beans>",
      ],
      [2],
    ],
    [
      "appsettings.json",
      [
        "{",
        '  "host": "db.example.com",',
        '  "password": "hunter2hunter2",',
        '  "port": 5432',
        "}",
      ],
      [2],
    ],
    [
      "nginx.conf",
      [
        "location /api {",
        "  proxy_pass https://acme:hunter2hunter2@api.example.com;",
        "  proxy_read_timeout 60s;",
        "}",
      ],
      [1],
    ],
    [
      "deploy.sh",
      [
        "#!/bin/sh",
        "export DB_PASSWORD=hunter2hunter2",
        "exec ./run --port 80",
      ],
      [1],
    ],
    [
      "build.gradle",
      [
        "repositories {",
        "  maven {",
        "    url 'https://repo.example.com/maven'",
        "    credentials { password = 'hunter2hunter2' }",
        "  }",
        "}",
      ],
      [3],
    ],
    [
      "Jenkinsfile",
      [
        "pipeline {",
        "  environment {",
        "    API_TOKEN = 'hunter2hunter2'",
        "    REGION = 'eu-1'",
        "  }",
        "}",
      ],
      [2],
    ],
    [
      "docs/setup.md",
      [
        "# Setup",
        "",
        "Sign in with password: hunter2hunter2",
        "",
        "Then deploy.",
      ],
      [2],
    ],
    [
      ".env.example",
      ["PORT=3000", "DB_PASSWORD=hunter2hunter2", "DB_USER=acme"],
      [1],
    ],
  ])("%s", (path, lines, hidden) => {
    expect(filtered(path, lines)).toEqual(hiding(lines, hidden));
    const result = filterFile(path, lines.join("\n"));
    expect(result).toMatchObject({ redacted: hidden.length });
    expectHiddenEverywhere(path, lines, hidden);
  });

  it("keeps a clean file byte for byte", () => {
    const text = "a: 1\r\n\r\nb: ${B}\n\n";
    expect(filterFile("a.yml", text)).toEqual({
      verdict: "allowed",
      text,
      redacted: 0,
    });
  });

  it("hides every line of a private key block", () => {
    const lines = [
      "# key",
      BEGIN_KEY,
      KEY_BODY,
      KEY_BODY,
      "Ab3=",
      END_KEY,
      "x",
    ];
    expect(filtered("notes.txt", lines)).toEqual(
      hiding(lines, [1, 2, 3, 4, 5])
    );
    const cut = lines.slice(0, 4);
    expect(filtered("notes.txt", cut)).toEqual(hiding(cut, [1, 2, 3]));
  });

  it("hides a PGP private key block", () => {
    const lines = [
      `-----BEGIN PGP ${"PRIVATE"} KEY BLOCK-----`,
      "",
      "lQOYBF",
      `-----END PGP ${"PRIVATE"} KEY BLOCK-----`,
      "x",
    ];
    expect(filtered("notes.txt", lines)).toEqual(hiding(lines, [0, 1, 2, 3]));
  });

  it("keeps Windows line endings and a missing final newline", () => {
    expect(
      filterFile("a.properties", "a=1\r\npassword=hunter2hunter2\r\nb=2")
    ).toEqual({
      verdict: "allowed",
      text: `a=1\r\n${REDACTED_LINE}\r\nb=2`,
      redacted: 1,
    });
    expect(filterFile("a.properties", "a=1\npassword=hunter2hunter2")).toEqual({
      verdict: "allowed",
      text: `a=1\n${REDACTED_LINE}`,
      redacted: 1,
    });
  });

  it("reads a minified JSON with a credential as one hidden line", () => {
    expect(
      filterFile("a.json", '{"host":"x","password":"hunter2hunter2","port":1}')
    ).toEqual({ verdict: "allowed", text: REDACTED_LINE, redacted: 1 });
  });

  it("hides a very long line with a secret-like key unread", () => {
    const long = `${"a ".repeat(10_001)}password of the day`;
    expect(filtered("a.txt", ["x", long])).toEqual(["x", REDACTED_LINE]);
    expect(filtered("a.txt", ["x", "a ".repeat(10_001)])).toHaveLength(2);
  });

  it("keeps references and hides their literal defaults", () => {
    const lines = [
      "password: ${DB_PASSWORD}",
      "password: ${DB_PASSWORD:changeme}",
    ];
    expect(filtered("a.yml", lines)).toEqual(hiding(lines, [1]));
  });

  it("matches code files with the code rules", () => {
    const lines = [
      "const token = request.getToken();",
      'const password = "hunter2hunter2";',
      "return login(token, password);",
    ];
    expect(filtered("src/a.ts", lines)).toEqual(hiding(lines, [1]));
    const go = ['password := "hunter2hunter2"', "x := 1"];
    expect(filtered("a.go", go)).toEqual(hiding(go, [0]));
  });
});

describe("filterFile: values on another line than their key", () => {
  it.each<[string, string, string[], number[]]>([
    [
      "block scalar |",
      "a.yml",
      ["db:", "  password: |", "    hunter2", "", "    ab", "  port: 1"],
      [2, 4],
    ],
    [
      "block scalar >-",
      "a.yml",
      ["- password: >- # note", "    hunter2", "  port: 1"],
      [1],
    ],
    [
      "block scalar of references",
      "a.yml",
      ["password: |", "  ${{ vars.PW }}", "port: 1"],
      [],
    ],
    ["plain value below", "a.yml", ["password:", "  hunter2", "port: 1"], [1]],
    [
      "prose list below",
      "a.md",
      ["- the token:", "  - `issuer` is the server", "  - `hunter2`"],
      [2],
    ],
    ["list below", "a.yml", ["token:", "- hunter2", "port: 1"], [1]],
    [
      "nested mapping",
      "a.yml",
      ["token:", "  ttl: 3600", "  issuer: acme", "port: 1"],
      [],
    ],
    [
      "nested value",
      "a.json",
      ['"password": {', '  "type": "text",', '  "value": "hunter2"', "}"],
      [2],
    ],
    [
      "quoted value over lines",
      "a.yml",
      ['password: "hun', '  ter2"', "port: 1"],
      [0, 1],
    ],
    [
      "plain value over lines",
      "a.yml",
      ["password: hunter2", "  hunter2", "port: 1"],
      [0, 1],
    ],
    [
      "properties continuation",
      "a.properties",
      ["app.password=\\", "  hunter2\\", "  hunter2", "port=1"],
      [1, 2],
    ],
    [
      "shell option continuation",
      "run.sh",
      ["run --password \\", "  hunter2 \\", "  --port 80"],
      [1],
    ],
    [
      "name then value",
      "a.yml",
      [
        "env:",
        "  - name: DB_PASSWORD",
        "    value: hunter2hunter2",
        "  - name: DB_HOST",
        "    value: db.example.com",
      ],
      [2],
    ],
    [
      "value then name",
      "a.yml",
      [
        "env:",
        "  - value: db.example.com",
        "    name: DB_HOST",
        "  - value: hunter2hunter2",
        "    name: DB_PASSWORD",
      ],
      [3],
    ],
    [
      "name, then something else, then a block value",
      "a.yml",
      [
        "- name: DB_PASSWORD",
        "  required: true",
        "  value: |",
        "    hunter2",
        "- name: X",
      ],
      [3],
    ],
    [
      "name with a reference",
      "a.yml",
      [
        "- name: DB_PASSWORD",
        "  value: ${DB_PASSWORD}",
        "- name: API_TOKEN",
        "  valueFrom:",
        "    secretKeyRef:",
      ],
      [],
    ],
    [
      "JSON pair",
      "a.json",
      [
        "{",
        '  "name": "DB_PASSWORD",',
        '  "value": "hunter2hunter2"',
        "}, {",
        '  "name": "DB_HOST",',
        '  "value": "db.example.com"',
        "}",
      ],
      [2],
    ],
    [
      "pair on one line",
      "a.yml",
      ["- { name: DB_PASSWORD, value: hunter2 }", "- { name: A, value: b }"],
      [0],
    ],
    [
      "XML pair",
      "a.xml",
      [
        "<property>",
        "  <name>db.password</name>",
        "  <value>hunter2</value>",
        "</property>",
      ],
      [2],
    ],
    [
      "block scalar with a comment naming the key",
      "a.yml",
      ["db:", "  password: | # database password", "    hunter2", "  port: 1"],
      [2],
    ],
    [
      "comment that looks like a key",
      "a.yml",
      ["password: | # see the token:", "  hunter2", "port: 1"],
      [1],
    ],
    [
      "comment before a value below",
      "a.yml",
      ["password: # rotate this token", "  hunter2", "port: 1"],
      [1],
    ],
    [
      "comment before a quoted value below",
      "a.yml",
      ["db:", "  password:   # the secret", '    "hunter2"'],
      [2],
    ],
    [
      "comment line before a list",
      "a.yml",
      ["token:", "  # c", "  - hunter2hunter2", "port: 1"],
      [2],
    ],
    [
      "comment line at another column",
      "a.yml",
      ["token:", "    # c", "  hunter2hunter2", "port: 1"],
      [2],
    ],
    [
      "XML name attribute, value child",
      "a.xml",
      [
        '<property name="password">',
        "  <description>login</description>",
        "  <value>hunter2</value>",
        "</property>",
        "<value>b</value>",
      ],
      [2],
    ],
    [
      "XML name attribute, value child over lines",
      "a.xml",
      [
        '<property name="password">',
        '  <value type="x">',
        "    hunter2",
        "  </value>",
        "</property>",
      ],
      [2],
    ],
    [
      "XML key attribute, text below",
      "a.xml",
      ['<entry key="db.password">', "  hunter2", "</entry>", "<a>b</a>"],
      [1],
    ],
    [
      "XML key attribute, reference below",
      "a.xml",
      ['<entry key="db.password">', "  ${DB_PASSWORD}", "</entry>"],
      [],
    ],
    [
      "XML param-name and param-value",
      "web.xml",
      [
        "<init-param>",
        "  <param-name>password</param-name>",
        "  <param-value>hunter2</param-value>",
        "</init-param>",
        "<init-param>",
        "  <param-name>host</param-name>",
        "  <param-value>db</param-value>",
        "</init-param>",
      ],
      [2],
    ],
    [
      "XML env-entry, value first",
      "web.xml",
      [
        "<env-entry>",
        "  <env-entry-value>hunter2</env-entry-value>",
        "  <env-entry-name>db.password</env-entry-name>",
        "</env-entry>",
      ],
      [1],
    ],
    [
      "XML attributes over lines",
      "a.xml",
      ['<constructor-arg name="password"', '   value="hunter2"/>', "<a/>"],
      [1],
    ],
    [
      "XML attributes over lines, value first",
      "web.config",
      [
        '<add value="hunter2"',
        '   key="DbPassword"/>',
        '<add key="a"',
        '   value="b"/>',
      ],
      [0],
    ],
    [
      "XML attributes each on a line",
      "a.xml",
      ["<add", '  key="DbPassword"', '  type="x"', '  value="hunter2"', "/>"],
      [3],
    ],
    [
      "list after a brace",
      "a.json",
      ['{ "password": [', '  "hunter2"', "] }"],
      [1],
    ],
    [
      "value below, before a closing brace",
      "a.json",
      ['[{ "password":', '   "hunter2" }]'],
      [1],
    ],
    [
      "list after two braces",
      "a.json",
      ['{ "db": { "password": [', '  "hunter2",', '  "hunter3"', "] } }"],
      [1, 2],
    ],
    [
      "nested value after a brace",
      "a.json",
      ['{ "password": {', '  "value": "hunter2"', "} }"],
      [1],
    ],
    [
      "nested value after a brace on its own line",
      "a.json",
      ['"password":', "  {", '    "value": "hunter2"', "  }"],
      [2],
    ],
    [
      "list that starts with a list",
      "a.yml",
      ["password: [", "  [x1y],", "  hunter2", "]"],
      [2],
    ],
    [
      "block scalar after a brace",
      "a.yml",
      ["{ password: |", "  hunter2", "}"],
      [1],
    ],
    [
      "indented list after a brace",
      "a.tf",
      ["  { secret = [", '    "hunter2",', "  ] }"],
      [1],
    ],
    [
      "secret between a name and its block value",
      "a.yml",
      [
        "- name: API_TOKEN",
        "  password: |",
        "    hunter2",
        "  value: |",
        "    hunter3",
        "- a: b",
      ],
      [2, 4],
    ],
    [
      "XML element closed in another case",
      "a.xml",
      ["<Password>", "  one1", "  hunter2", "</password>", "<a>b</a>"],
      [1, 2],
    ],
    [
      "XML element never closed",
      "a.xml",
      ["<password>", "  one1", "  hunter2", "<a>b</a>", "  text"],
      [1, 2],
    ],
    [
      "placeholder never closed in prose",
      "a.md",
      ["<password>", "is yours", "to choose"],
      [1],
    ],
    [
      "placeholder that looks like an element",
      "a.md",
      ["Open host?user=acme&pass=<PASSWORD>&x=1", "Then:", "deploy it", "</a>"],
      [0],
    ],
    [
      "plist entries",
      "a.plist",
      [
        "<key>Host</key>",
        "<string>db.example.com</string>",
        "<key>Password</key>",
        "<string>hunter2</string>",
        "<key>Port</key>",
        "<string>5432</string>",
      ],
      [1, 3, 5],
    ],
    [
      "JSON pair after a brace",
      "a.json",
      [
        '[{ "name": "DB_PASSWORD",',
        '   "value": "hunter2" },',
        ' { "name": "A",',
        '   "value": "b" }]',
      ],
      [1],
    ],
    [
      "JSON pair after a brace, value first",
      "a.json",
      ['[{ "value": "hunter2",', '    "name": "DB_PASSWORD" }]'],
      [0],
    ],
    [
      "words that end in key and value",
      "a.yml",
      [
        "- ParameterKey: DbPassword",
        "  ParameterValue: hunter2",
        "- envName: API_TOKEN",
        "  envValue: hunter2",
        "- envName: HOST",
        "  envValue: db",
      ],
      [1, 3],
    ],
    [
      "XML element over lines",
      "a.xml",
      ["<password>", "  hunter2", "</password>", "<port>1</port>"],
      [1],
    ],
    [
      "XML value child, parent closed far below",
      "a.xml",
      [
        '<property name="password">',
        "  <value>hunter2</value>",
        ...Array.from({ length: 55 }, () => "  <!-- a -->"),
        "</property>",
      ],
      [1],
    ],
  ])("%s", (_name, path, lines, hidden) => {
    expect(filtered(path, lines)).toEqual(hiding(lines, hidden));
    expectHiddenEverywhere(path, lines, hidden);
  });

  // Every form a review or a comparison with an earlier version found: the
  // lines with `hunter2` are hidden, also when a patch ends right after them.
  it.each([
    ["a.yml", "token: |\n      # c\n  hunter2x"],
    ["a.yml", "password: >- # password: secret\n  hunter2"],
    ["a.yml", "password:\t# token\n  hunter2"],
    ["a.yml", "password: # secret\n  - hunter2"],
    ["a.yml", "password: &pw # the password\n  hunter2"],
    ["a.yml", "password: !!str | # the password\n  hunter2"],
    ["a.yml", "password: hun # the password\n  hunter2"],
    ["a.yml", 'password: "hun # the password\n  hunter2"'],
    ["a.yml", "password: # a # the token: b\n  hunter2"],
    ["a.yml", "- name: DB_PASSWORD # the password name\n  value: hunter2"],
    ["a.yml", "- name: DB_PASSWORD\n  # c\n  value: hunter2"],
    ["a.yml", "- name: DB_PASSWORD\n  value: # the token\n    hunter2"],
    ["a.yml", "- name: DB_PASSWORD\n  default: hunter2"],
    [
      "a.json",
      '[{\n "ParameterKey": "DbPassword",\n "ParameterValue": "hunter2"\n}]',
    ],
    [
      "a.json",
      '{"env":[\n{"name":"A","value":"b"},\n{"name":"DB_PASSWORD",\n"value":"hunter2"}]}',
    ],
    ["a.json", '{ "password": [\n  {\n   "value": "hunter2"\n  }\n] }'],
    ["a.json", '{ "password": [ {\n   "value": "hunter2"\n} ] }'],
    ["a.json", '{ "password": [ [\n   "hunter2"\n] ] }'],
    [
      "web.xml",
      "<env-entry-name>db.password</env-entry-name>\n<env-entry-type>java.lang.String</env-entry-type>\n<env-entry-value>hunter2</env-entry-value>",
    ],
    [
      "a.xml",
      "<name>db.password</name>\n<description>the password</description>\n<value>hunter2</value>",
    ],
    ["a.xml", "<name>password</name>\n<value>\n hunter2\n</value>"],
    ["a.xml", "<id>password</id>\n<value>hunter2</value>"],
    ["web.config", '<add key="DbPassword" value="hunter2"/>'],
    ["a.xml", '<property name="password"><value>hunter2</value></property>'],
    ["a.xml", '<property name="password"><value>\n  hunter2\n</value>'],
    [
      "a.xml",
      '<bean><property\n name="password">\n<value>hunter2</value>\n</property></bean>',
    ],
    [
      "a.xml",
      '<property name="password">\n  <value><![CDATA[hunter2]]></value>\n</property>',
    ],
    [
      "a.xml",
      '<property name="password">\n  <!-- c -->\n  <value>hunter2</value>\n</property>',
    ],
    [
      "a.xml",
      '<entry key="password">\n  <value>\n    hunter2\n  </value>\n</entry>',
    ],
    ["a.xml", '<add key="password" note="a<b"\n  value="hunter2"/>'],
    ["a.xml", '<add key="password" note="a<b\n  c"\n  value="hunter2"/>'],
    ["a.jsp", '<param name="password" title="<%=t%>"\n  value="hunter2"/>'],
    ["a.xml", "<password>\n\n\n  hunter2"],
    ["a.xml", "<password>\n  hunter2\n</db:password>"],
    ["a.xml", "<password>\n  <!-- c -->\n  hunter2\n</password>"],
    ["a.md", "<password>\n one\n hunter2\n</PASSWORD>"],
    ["a.yml", "x-uri: https://acme:hunter2@example.com"],
    ["a.yml", "token-uri: https://example.com/cb?access_token=hunter2x"],
    ["notes.txt", `${BEGIN_KEY}\nhunter2\n${END_KEY}`],
  ])("%s: %j", (path, text) => {
    const lines = text.split("\n");
    const hidden = lines.flatMap((line, i) =>
      line.includes("hunter2") ? [i] : []
    );
    expect(filterFile(path, text)).not.toMatchObject({
      text: expect.stringContaining("hunter2"),
    });
    expectHiddenEverywhere(path, lines, hidden);
    // A closing tag in another case or namespace is what the cut would lose.
    if (path.endsWith(".md")) return;
    const last = hidden.at(-1) ?? 0;
    expectHiddenEverywhere(path, lines.slice(0, last + 1), hidden);
  });

  // Hidden for their names alone; the value is a switch or a duration.
  it.each([
    ["a.yml", "auth: ${MAIL_AUTH:true}"],
    ["a.yml", 'auth: "${MAIL_AUTH:false}"'],
    ["compose.yaml", "MAIL_AUTH: ${MAIL_AUTH:-true}"],
    ["a.properties", "mail.smtp.auth=${MAIL_AUTH:true}"],
    ["a.yml", "access-token-ttl-seconds: ${ACCESS_TOKEN_TTL_SECONDS:86400}"],
    ["compose.yaml", "TOKEN_TTL_SECONDS: ${TOKEN_TTL_SECONDS:-604800}"],
    ["a.yml", 'token-ttl: "${TOKEN_TTL:3600}"'],
    ["a.yml", "token-ttl-ms: ${TOKEN_TTL_MS:3600000}"],
  ])("%s shows %s, also beside a hidden line", (path, line) => {
    expect(filtered(path, [line])).toEqual([line]);
    expect(filtered(path, [HIT, line])).toEqual([REDACTED_LINE, line]);
    const patch = `@@ -1,2 +1,2 @@\n+${HIT}\n-${line}\n+${line}`;
    expect(filterPatch(path, patch)).toEqual({
      text: `@@ -1,2 +1,2 @@\n+${REDACTED_LINE}\n-${line}\n+${line}`,
      redacted: 1,
    });
  });

  it.each([
    "passphrase: hunter2",
    "encryption-key: Zq8xW2nR5t",
    "url: redis://:hunter2@cache:6379",
  ])("a shown switch still turns on the strict rules for %s", (line) => {
    const lines = ["auth: ${MAIL_AUTH:true}", line];
    expect(filtered("a.yml", lines)).toEqual([lines[0], REDACTED_LINE]);
  });

  it.each(["auth: ${Zq8xW2nR5t:true}", "Zq8xW2nR5t_auth: ${MAIL_AUTH:true}"])(
    "hides %s, which repeats a hidden value",
    (line) => {
      expect(filtered("a.yml", ["password: Zq8xW2nR5t", line])).toEqual([
        REDACTED_LINE,
        REDACTED_LINE,
      ]);
    }
  );

  it.each([
    "auth: ${MAIL_AUTH:hunter2}",
    "auth: ${MAIL_AUTH:true}hunter2",
    "auth: ${MAIL_AUTH:-truehunter2}",
    "auth: ${MAIL_AUTH:?hunter2}",
    "auth: ${MAIL_AUTH:true} # hunter2",
    "password: ${SWITCH:true}hunter2",
    "password: ${SWITCH:true} hunter2",
    "password: ${SWITCH:-false}${OTHER:hunter2}",
    'DB_PASSWORD=${SWITCH:-true}"hunter2"',
    'DB_PASSWORD="${SWITCH:-true}"hunter2',
    "password: ${DB_PASSWORD:123456}",
    "auth_token: ${TOKEN:86400}",
    "mail: {auth: ${MAIL_AUTH:true}, passphrase: hunter2}",
  ])("still hides %s", (line) => {
    expect(filtered("a.yml", [line])).toEqual([REDACTED_LINE]);
  });

  it.each([
    "otp: ${OTP:482913}",
    "otp_sms: ${OTP_SMS:482913}",
    "password: ${AKIAABCDEFGHIJKLMNOP:true}",
    "auth: ${xoxb-abcdefghijklmnop:true}",
    "signature: ${SIGNATURE:hunterhunter}",
    "token-ttl: ${TOKEN_TTL:86400s3cret}",
    "token-ttl: ${TOKEN_TTL:${OTHER:hunter2}}",
    "token-ttl: ${TOKEN_TTL:86400}hunter2",
    'token-ttl: ${TOKEN_TTL:86400}"hunter2"',
    "token-ttl: ${TOKEN_TTL:86400},admin:hunter2",
  ])("still hides %s beside a hidden line", (line) => {
    expect(filtered("a.yml", [HIT, line])).toEqual([
      REDACTED_LINE,
      REDACTED_LINE,
    ]);
  });

  // Files of a type that may hold XML, but where `<token>` is a placeholder.
  it.each([
    ["deploy.sh", "# Usage: deploy.sh <host> <token>"],
    ["deploy.sh", "tag_version() { # <pin>"],
    ["Jenkinsfile", "// call with <user> <password>"],
    ["ci.yml", "# run: login <user> <password>"],
    ["schema.sql", "-- create a user identified by <password>"],
    ["deploy.sh", "# In <pin file>, every line that starts with a name"],
    ["a.md", "Run deploy.sh <host> <token>"],
  ])("%s keeps what is below %s", (path, line) => {
    const lines = [line, ...Array.from({ length: 60 }, (_, i) => `step ${i}`)];
    expect(filtered(path, lines)).toEqual(lines);
    expect(filtered(path, [HIT, ...lines])).toEqual([REDACTED_LINE, ...lines]);
    const patch = `@@ -0,0 +1,61 @@\n+${lines.join("\n+")}`;
    expect(filterPatch(path, patch).text).toBe(patch);
  });

  it.each([
    ["a.sh", ["echo '<password>", "hunter2", "</password>'"], [1]],
    ["a.xml", ["<user>a</user><password>", "hunter2", "</password>"], [1]],
    ["a.yml", ["xml: <db><password>", "  hunter2", "  </PASSWORD></db>"], [1]],
    ["a.xml", ["  <password>", "  hunter2"], [1]],
    // Its value stands on the tag itself.
    ["a.sh", ['echo \'<password value="hunter2">', "done"], [0]],
  ] as [string, string[], number[]][])(
    "still follows the element in %s: %j",
    (path, lines, hidden) => {
      expect(filtered(path, lines)).toEqual(hiding(lines, hidden));
      expectHiddenEverywhere(path, lines, hidden);
    }
  );

  it("does not apply to code files", () => {
    const lines = ["type A = {", "  password:", "    string;", "}"];
    expect(filtered("a.ts", lines)).toEqual(lines);
  });
});

describe("filterFile: credentials in code and commands", () => {
  // Assembled at run time, so that no scanner reads them as real tokens.
  const JWT = [
    ["ey", "JhY21lIjoiYWNtZSJ9"],
    ["ey", "JzdWIiOiJodW50ZXIyIn0"],
    ["Zm9v", "YmFyLWh1bnRlcjI_eA"],
  ]
    .map((part) => part.join(""))
    .join(".");
  const [JWT_HEAD, JWT_BODY] = JWT.split(".");
  const command = (text: string) => text.replaceAll("c_url", "curl");
  const VALUE = '@Value("${app.security.secret_key:';

  /** Hides exactly `hidden` in a clean file, and at least them elsewhere. */
  const hides = (path: string, lines: string[], hidden: number[]) => {
    expect(filtered(path, lines)).toEqual(hiding(lines, hidden));
    expectHiddenEverywhere(path, lines, hidden);
  };

  it.each([
    ["A.java", `  private static final String SAMPLE = "${JWT}";`],
    ["a.sql", `INSERT INTO setting VALUES (1, '${JWT}');`],
    ["a.sql", `  (2, 'note', '${JWT}'),`],
    ["a.md", `Use ${JWT}.`],
    ["a.ts", `const a = "x\\n${JWT}";`],
    ["a.min.js", `${"a.b;".repeat(6000)}"${JWT}"`],
  ])("hides a complete JWT in %s (%#)", (path, line) => {
    hides(path, ["-- a", line, "-- b"], [1]);
  });

  it.each([
    `String prefix = "${JWT_HEAD}";`,
    `String start = "${JWT_HEAD}.${JWT_BODY}";`,
    `String sample = "${JWT_HEAD}.${JWT_BODY}.signature";`,
    `String sample = "${JWT_HEAD}...";`,
    "return keyJoin.eyJoin.toString(eyJ.eyJ);",
  ])("keeps what is no complete JWT in a file: %#", (line) => {
    expect(filtered("A.java", [line])).toEqual([line]);
    expect(filtered("a.sql", [line])).toEqual([line]);
    // Patches hide long random words, as the parts of a JWT are.
    const shown = line.includes(JWT_HEAD ?? "") ? REDACTED_LINE : line;
    expect(filterPatch("A.java", `@@ -1 +1 @@\n+${line}`).text).toBe(
      `@@ -1 +1 @@\n+${shown}`
    );
  });

  it.each<[string, string[], number[]]>([
    ["one line", [`${VALUE}hunter2}")`, "private String a;"], [0]],
    ["a short word", ['@Value("${db.password:sa}")', "String a;"], [0]],
    ["an encoder prefix", ['@Value("${db.password:{noop}hunter2}")'], [0]],
    ["a nested default", ['@Value("${db.password:${PW:hunter2}}")'], [0]],
    ["text after a reference", ['@Value("${db.password:${PW}hunter2}")'], [0]],
    ["a SpEL literal", ["@Value(\"${db.password:#{'hunter2'}}\")"], [0]],
    ["an open brace", ['@Value("${db.password:{hunter2}")'], [0]],
    ["an open bracket", ['@Value("${db.password:[hunter2}")'], [0]],
    ["an open angle", ['@Value("${db.password:<hunter2}")'], [0]],
    ["an indexed name", ['@Value("${db[0].password:hunter2}")'], [0]],
    [
      "joined strings",
      [
        `  ${VALUE}AbChunter2\\n" +`,
        '         " dEfhunter2\\n" +',
        '         " gHihunter2=}")',
        "  private String key;",
      ],
      [0, 1, 2],
    ],
    [
      "joined strings that start empty",
      [`${VALUE}" +`, '  "hunter2}")', "private String key;"],
      [0, 1],
    ],
    [
      "joined strings after an encoder prefix",
      ['@Value("${db.password:{noop}hunter2" +', '  "hunter2}")', "a;"],
      [0, 1],
    ],
    [
      "joined strings in a comment",
      [`// ${VALUE}hunter2" +`, '//   "hunter2}")', "// String key;"],
      [0, 1],
    ],
  ])("hides a Spring default: %s", (_name, lines, hidden) => {
    hides("A.java", lines, hidden);
    expectHiddenEverywhere("a.md", lines, hidden);
  });

  it.each([
    '@Value("${db.password}")',
    '@Value("${db.password:}")',
    "@Value(\"${db.password:''}\")",
    '@Value("${db.password:<password>}")',
    '@Value("${db.password:${OTHER}}")',
    '@Value("${db.password:${OTHER:}}")',
    '@Value("${token.ttl:3600}")',
    '@Value("${app.secret-name:acme}")',
  ])("keeps %s", (line) => {
    const lines = [line, 'String a = "b" +', '  "c";'];
    expect(filtered("A.java", lines)).toEqual(lines);
    expect(filtered("A.java", ['secret = "hunter2x";', ...lines])).toEqual([
      REDACTED_LINE,
      ...lines,
    ]);
    const patch = `@@ -1 +1 @@\n+${lines.join("\n+")}`;
    expect(filterPatch("A.java", patch).text).toBe(patch);
  });

  it("keeps the message of a variable that must be set", () => {
    const lines = ["DB_PASSWORD: ${DB_PASSWORD:?set it in .env}"];
    expect(filtered("a.yml", lines)).toEqual(lines);
    expect(filtered("a.ts", lines)).toEqual(lines);
  });

  // The config rules, which patches of code add, hide these there.
  it.each([
    '@Value("${db.password:#{null}}")',
    '@Value("${db.password:{password}}")',
    '@Value("${db.password:[]}")',
  ])("keeps %s in a file", (line) => {
    expect(filtered("A.java", [line])).toEqual([line]);
  });

  it.each<[string, string[], number[]]>([
    [
      "trailing plus",
      ['secret = "hunter2" +', '  "hunter2" + "x" +', '  "hunter2";', "a();"],
      [0, 1, 2],
    ],
    [
      "leading plus",
      ['String token = "hunter2"', '  + "hunter2"', '  + "x";', '"y" + z;'],
      [0, 1, 2],
    ],
    [
      "comments and empty lines between",
      ['secret: "hunter2" + // a', "", "  // b", '  "hunter2" /* c */', "}"],
      [0, 3],
    ],
    [
      "text after a quote",
      ['secret = "hunter2x\'s own" +', '  "hunter2";', "a();"],
      [0, 1],
    ],
    [
      "backslash after the plus",
      ['KEY_TOKEN = "hunter2" + \\', '  "hunter2" + \\ ', '  "x"', "a()"],
      [0, 1, 2],
    ],
    [
      "hash comments",
      ['token = "hunter2" + # a', "  # b", '  "hunter2" # c', "a()"],
      [0, 2],
    ],
    [
      "block comments",
      [
        'token = "hunter2" /* a */ + /* b',
        "   * c",
        '   */ "hunter2" +',
        "  /* d",
        "   */",
        '  /* e */ "hunter2" /* f */',
        '  /* g */ + "x"; /* h',
        '  "i" */',
      ],
      [0, 2, 5, 6],
    ],
    [
      "more than five lines",
      ['token = "" +', ...Array(8).fill('  "hunter2" +'), '  "x";', '"y"'],
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    ],
    [
      "code after the last string",
      ['token = "hunter2" +', '  "hunter2".trim() +', '  "next";'],
      [0, 1],
    ],
    ["empty start", ['password = "" +', '  "hunter2";', "a();"], [0, 1]],
    [
      "escaped quote",
      ['password = "hunter2\\"" +', "  'hunter2\\'' +", '  "x");', '"y"'],
      [0, 1, 2],
    ],
  ])("follows a joined literal: %s", (_name, lines, hidden) => {
    hides("a.ts", lines, hidden);
    expectHiddenEverywhere("a.md", lines, hidden);
  });

  it("follows a joined literal for fifty lines", () => {
    const lines = ['token = "abcdef" +', ...Array(60).fill('  "abc" +')];
    const hidden = Array.from({ length: 51 }, (_, i) => i);
    expect(filtered("a.ts", lines)).toEqual(hiding(lines, hidden));
  });

  it("fails closed when following takes too much work", () => {
    const lines = Array(5000).fill('"${token:a" +');
    expect(filtered("a.ts", lines)).toBe("withheld");
    const patch = lines.map((line) => `+${line}`).join("\n");
    const { redacted } = filterPatch("a.ts", `@@ -1 +1 @@\n${patch}`);
    expect(redacted).toBe(5001);
  });

  it("reads a long commented block without withholding the file", () => {
    const lines = Array.from({ length: 300 }, (_, i) => `// token: "abc${i}"`);
    expect(filterFile("a.go", lines.join("\n"))).toMatchObject({
      verdict: "allowed",
    });
    const patch = lines.map((line) => ` ${line}`).join("\n");
    const { text } = filterPatch("a.go", `@@ -1 +1 @@\n${patch}\n+x`);
    expect(text).toContain("\n+x");
  });

  it.each([
    ["A.kt", 'val password: String = "hunter2"'],
    ["A.kt", 'val password: String? = "hunter2"'],
    ["a.ts", 'const secret: string = "hunter2";'],
    ["a.ts", 'const secret: string | null = "hunter2";'],
    ["a.ts", "private secret?: string='hunter2';"],
    ["a.ts", 'const token: Record<string, Array<string>>[] = "hunter2";'],
    ["a.py", 'password: Optional[str] = "hunter2"'],
    ["a.go", 'const password string = "hunter2"'],
    ["a.ts", 'f(token: string = "hunter2", a: string) {'],
  ])("hides a typed declaration in %s: %s", (path, line) => {
    hides(path, ["a", line, "b"], [1]);
  });

  it.each<[string, string[], number[]]>([
    ["A.java", ["String secret =", '    "hunter2";', '"next";'], [1]],
    ["a.go", ["token :=", '  "hunter2"', '"next"'], [1]],
    ["a.ts", ["const password: string = // a", "", "  'hunter2';"], [2]],
    ["a.ts", ["a = {", "  password:", '    "hunter2",', "}"], [2]],
    ["a.ts", ["f({ a, 'password':", '  "hunter2" });'], [1]],
    ["a.py", ['PASSWORD = ("hunter2")', "b"], [0]],
    ["a.ts", ['const secret: string = ( /* a */ "hunter2");', "b"], [0]],
    ["a.ts", ["a = {", '  password: ("hunter2"),', "}"], [1]],
    [
      "a.py",
      ['PASSWORD = ("abc" +', '  "hunter2"', '  + "x")', '"b"'],
      [0, 1, 2],
    ],
    ["a.py", ["PASSWORD = (", "  # a", '  "hunter2"', ")"], [2]],
    ["a.py", ["PASSWORD = \\", '  "hunter2"  # a', "b"], [1]],
    ["A.java", ["token = /* a", "  b */", '  ("hunter2");'], [2]],
    [
      "A.java",
      [
        "String secret =",
        '    "hunter2"',
        "    // a",
        '    + "hunter2";',
        "b;",
      ],
      [1, 3],
    ],
  ])(
    "hides a literal in brackets or below its key in %s: %j",
    (path, lines, hidden) => {
      hides(path, lines, hidden);
    }
  );

  it.each([
    "password: string;",
    "type A = { token: string };",
    'token: string = "";',
    "password: string | null = null;",
    '(password: string) => "hunter2";',
    'const a = { token: a == "abcdef" };',
    'const password: string = getenv("DB_PASSWORD");',
    'case TOKEN: type = "refresh";',
    'const password: string = "Enter your password";',
    'const token: string = "access-token-value here";',
    'const secret: string = "client_secret";',
    'case TOKEN:\n  "refresh";',
    'const a = ok ? token :\n  "missing";',
    'if (token ==\n  "missing") {}',
    'const f = token =>\n  "missing";',
    'password =\n  getenv("DB_PASSWORD");',
    "password =\n  process.env.DB_PASSWORD;",
    'password:\n  "Enter your password",',
    'token =\n  "Bearer " + x;',
    'token =\n  "abcdef".concat(x);',
    'token =\n\n\n\n\n\n\n\n  "abcdef";',
    'def check(user, password):\n  "Checks."',
    'password = f(\n  "abcdef")',
    'password = (a + "abcdef")',
    'password = ("abcdef" + a)',
    'password = ("Enter your password")',
    'password = ("Enter your " +\n  "password")',
    'case TOKEN: ("refresh");',
    'const a = ok ? token : ("missing");',
    'const f = token => ("missing");',
  ])("keeps the code %j", (text) => {
    expect(filterFile("a.ts", text)).toMatchObject({ text });
    // The config rules read a type as a value in patches.
    if (!text.includes("\n")) return;
    const patch = `@@ -1 +1 @@\n+${text.replaceAll("\n", "\n+")}`;
    expect(filterPatch("a.ts", patch).text).toBe(patch);
  });

  it("follows a joined literal of the strict pass", () => {
    const lines = [
      'password = "hunter2hunter2";',
      'config.setPassphrase("hunter2" +',
      '  "abc");',
      'String salt = "hunter2" +',
      '  "abc";',
      '"abc";',
    ];
    expect(filtered("A.java", lines)).toEqual(hiding(lines, [0, 1, 2, 3, 4]));
  });

  it("stops where no string is joined", () => {
    for (const lines of [
      ['secret = "hunter2x";', '"next" + a'],
      ['secret = "hunter2x" + a +', '  "next";'],
      ['secret = "hunter2x" +', "  next +", '  "last";'],
      ['login(secret = "hunter2x", "a" +', '  "next");'],
    ]) {
      expect(filtered("a.ts", lines)).toEqual(hiding(lines, [0]));
    }
    const prose = ['String password = "Enter the password " +', '  "again";'];
    expect(filtered("A.java", prose)).toEqual(prose);
    const sql = ['"SELECT token," +', '  "name, password=" +', '  "x"'];
    expect(filtered("A.java", sql)).toEqual(sql);
  });

  it("keeps Windows line endings in joined literals", () => {
    expect(
      filterFile("A.java", 'secret = "hunter2" +\r\n  "abc";\r\nx\r\n')
    ).toEqual({
      verdict: "allowed",
      text: `${REDACTED_LINE}\r\n${REDACTED_LINE}\r\nx\r\n`,
      redacted: 2,
    });
  });

  it.each([
    "c_url -u acme:hunter2 https://example.com",
    "c_url -uacme:hunter2 https://example.com",
    "c_url -X POST -sSu acme:hunter2 https://example.com",
    "c_url https://example.com -u 'acme:hunter2'",
    'c_url -u"acme:hunter2" https://example.com',
    'c_url -u "acme:hunter2 x" https://example.com',
    'c_url -u acme:"hunter2" https://example.com',
    'c_url -u "acme":"hunter2" https://example.com',
    "c_url --user acme:hunter2 https://example.com",
    "c_url --user=acme:hunter2 https://example.com",
    'c_url --user "acme:hunter2" https://example.com',
    'c_url -u "$USER:hunter2" https://example.com',
    'c_url -u "${USER:-acme}:hunter2" https://example.com',
    'c_url -u "acme:${PASS:-hunter2}" https://example.com',
    "c_url -u :hunter2 https://example.com",
    "c_url -u '<user>:hunter2' https://example.com",
    "Run `c_url -u acme:hunter2 https://example.com` once.",
    '"check": "c_url -u \\"acme:hunter2\\" https://example.com",',
    "c_url 'https://example.com?a|b;c&&d' -u acme:hunter2",
    'c_url -d "{\\"a\\":1;2}" -u acme:hunter2 https://example.com',
    '"check": "c_url -d \\"a;b\\" -u acme:hunter2",',
    "c_url $(a | b) -u acme:hunter2",
    "c_url https://example.com?a=1&amp;b=2 -u acme:hunter2",
    "c_url https://example.com && c_url -u acme:hunter2 https://example.com",
    "c_url https://example.com; X=$(c_url -u acme:hunter2 example.com)",
    "c_url -u 1000:hunter2 https://example.com",
    "c_url -u acme-client:secret https://example.com",
    "c_url -u $CLIENT:secret https://example.com",
    "c_url -u 'acme:[password]' https://example.com",
  ])("hides the password in %s", (text) => {
    const line = command(text);
    for (const path of ["a.sh", "a.md", "a.ts"]) {
      hides(path, ["# a", line, "b"], [1]);
    }
  });

  it("finds the option on a later line of the command", () => {
    const lines = [
      command("c_url -s \\"),
      "  -X POST \\",
      "  -u acme:hunter2 \\",
      "  https://example.com",
    ];
    for (const path of ["a.sh", "a.md", "a.ts"]) {
      expect(filtered(path, lines)).toEqual(hiding(lines, [2]));
      expectHiddenEverywhere(path, lines, [2]);
      for (const next of [
        [...lines.slice(0, 2), "  url", "run -u acme:staff x"],
        [...lines.slice(0, 2), "  url | \\", "  run -u acme:staff x"],
        [...lines.slice(0, 1), "  url && run \\", "  -u acme:staff x"],
      ]) {
        expect(filtered(path, next)).toEqual(next);
      }
    }
  });

  it.each([
    'c_url -u "$USER:$PASS" https://example.com',
    "c_url -u $USER:$PASS https://example.com",
    'c_url -u "${USER}:${PASS}" https://example.com',
    'c_url -u "${USER:-acme}:${PASS}" https://example.com',
    'c_url -u "${{ vars.USER }}:${{ vars.PASS }}" https://example.com',
    'c_url -u "$USER":"$PASS" https://example.com',
    'c_url -u "acme:$(cat /run/pw)" https://example.com',
    'c_url -u "acme:$(getpw)" https://example.com',
    'c_url -u "acme:${PASS:?missing}" https://example.com',
    "c_url -u %USER%:%PASS% https://example.com",
    'format("c_url -u %s:%s %s", user, pass, url)',
    'sh "c_url -u \\$USER:\\$PASS https://example.com"',
    "(c_url -u $USER:$PASS)",
    "c_url https://example.com -u <user>:<password>",
    'c_url -u "<user>:<password>" https://example.com',
    "c_url --user '<your user>:<your password>' https://example.com",
    "c_url -u {{user}}:{{password}} https://example.com",
    "c_url -u acme https://example.com",
    "c_url -u acme: https://example.com",
    "c_url -u : --negotiate https://example.com",
    "c_url -H Output:json --url https://example.com:8080/a",
    "c_url --user-agent acme:v1 https://example.com",
    "sudo -u acme c_url https://example.com:8080/a",
    "docker run -u acme:staff c_url",
    "c_url https://example.com | docker run -i -u acme:staff x",
    "c_url https://example.com; docker run -u acme:staff x",
    "c_url 'https://example.com' && docker run -u acme:staff x",
    "docker run --name c_url -u 1000:1000 x",
    "c_url -u USERNAME:PASSWORD https://example.com",
    'c_url -u "user:password" https://example.com',
    'c_url -u \\"user\\":\\"password\\" https://example.com',
    "c_url -u '<user>:[password]' https://example.com",
    "c_url -u '[user]:secret' https://example.com",
    "c_url -u 'acme:<password>' https://example.com",
    "c_url -u 'user:[your password]' https://example.com",
  ])("keeps the command %s", (text) => {
    const line = command(text);
    // Outside prose, `<password>` is read as an XML element.
    const paths = line.includes("<password>") ? [] : ["a.sh"];
    for (const path of [...paths, "a.md", "a.ts"]) {
      expect(filtered(path, [line])).toEqual([line]);
    }
    const patch = `@@ -1 +1 @@\n+${line}`;
    expect(filterPatch("a.ts", patch).text).toBe(patch);
  });

  it("hides a JWT in a combined diff", () => {
    const patch = ["@@@ -1 -1 +1 @@@", `++a = "${JWT}"`, "++b"];
    const { text } = filterPatch("a.ts", patch.join("\n"));
    expect(text.split("\n")).toEqual([patch[0], `+${REDACTED_LINE}`, "++b"]);
  });

  it("leaves the rules for single values alone", () => {
    for (const line of [JWT, command("c_url -u acme:hunter2 example.com")]) {
      expect(containsSecret(line)).toBe(false);
      expect(redactSecretLines(line).redacted).toBe(1);
    }
  });

  it.each([
    ["eyJ", 100_000],
    ["eyJaaaaa.", 100_000],
    ["${token:", 60_000],
    ['"${token:', 60_000],
    ['token="a"+', 60_000],
    ['token="\\a', 60_000],
    ["c_url -u ", 60_000],
    ['c_url -u "', 60_000],
    ["c_url <{${$(", 60_000],
    ['token = "abcdef" +\n', 60_000],
    ['"x" + token = "abcdef" +\n', 60_000],
    ["c_url -u a \\\n", 60_000],
    ["c_url;", 60_000],
    ['token="a"/*', 40_000],
    ["token: a<", 40_000],
    ["token =\n", 60_000],
    ["// token =\n", 40_000],
  ])(
    "reads %j repeated in about one pass",
    (piece, count) => {
      const text = command(piece).repeat(count);
      const start = Date.now();
      filterFile("a.ts", text);
      filterPatch("a.ts", `@@ -1 +1 @@\n+${text.replaceAll("\n", "\n+")}`);
      expect(Date.now() - start).toBeLessThan(15_000);
    },
    60_000
  );
});

describe("filterFile: strict pass", () => {
  const TRIGGER = "password: hunter2hunter2";

  it.each([
    ["a.yml", "passphrase: correcthorse"],
    ["a.yml", 'passphrase: "correct horse battery"'],
    ["a.yml", "signature-key: abcdefgh"],
    ["a.yml", "credential: abcdefgh"],
    ["a.yml", "password-salt: abcdefgh"],
    ["a.yml", "auth: acme:hunter2"],
    ["a.yml", `anything: ${RANDOM_40}`],
    ["a.yml", `command: run ${RANDOM_40} now`],
    ["a.yml", "url: redis://:hunter2@cache.example.com"],
    ["a.yml", "userpass: abcdefgh"],
    ["a.yml", "auth-uri: https://acme:hunter2@example.com"],
    ["a.yml", "auth-url: ldap://acme:hun/ter2@example.com"],
    ["a.yml", "auth-host: acme:hunter2@example.com"],
    ["a.yml", "cache: redis://:hun/ter2x@example.com"],
    ["a.yml", "cache: redis://:ab/hun/ter2x@example.com/0"],
    ["a.yml", "cache: redis://acme:hun/ter2x@example.com"],
    ["a.yml", "token-host: redis://:hunter2@example.com"],
    ["a.conf", "smtp_pass abcdefg1"],
    ["a.md", "**Password:** hunter2"],
    ["a.md", "| Password | hunter2 |"],
    ["a.md", "Kata sandi: hunter2"],
    ["a.md", 'curl -d "{\\"password\\": \\"hunter2\\"}" example.com'],
    ["a.sh", "login --password hunter2"],
    ["a.sh", "curl -u acme:hunter2 https://example.com"],
    ["a.sh", "sshpass -p hunter2 ssh acme@example.com"],
    ["a.conf", "requirepass hunter2"],
    ["a.conf", 'proxy_set_header Authorization "Basic YWNtZTpodW50ZXIy";'],
    ["a.xml", "<password><![CDATA[hunter2]]></password>"],
    ["a.xml", '<add key="DbPassword" value="hunter2"/>'],
    ["a.sql", "ALTER USER acme WITH PASSWORD 'hunter2';"],
    ["a.sql", "CREATE USER acme IDENTIFIED BY 'hunter2';"],
  ])("%s hides %s next to another credential", (path, line) => {
    expect(filtered(path, [TRIGGER, line, "z"])).toEqual([
      REDACTED_LINE,
      REDACTED_LINE,
      "z",
    ]);
    expectHiddenEverywhere(path, [line], [0]);
  });

  it.each([
    ["passphrase: correcthorse"],
    ["signature-key: abcdefgh"],
    [`anything: ${RANDOM_40}`],
  ])("keeps %s in a file without another credential", (line) => {
    expect(filtered("a.yml", [line, "z"])).toEqual([line, "z"]);
  });

  it.each([
    ["package-lock.json", `"integrity": "sha512-${RANDOM_40}${RANDOM_40}=="`],
    ["a.yml", `image: acme/app@sha256:${"0a1b2c3d".repeat(8)}`],
    [
      "a.yml",
      "class: com.example.acme.membership.config.MultiTenantConnectionProviderImpl",
    ],
    [
      "a.yml",
      "file: src/main/resources/db/migration/V20260102030405__create_member.sql",
    ],
    ["a.yml", "id: 3f2b8c1e-7a4d-4e6f-9b0a-1c2d3e4f5a6b"],
    ["a.sql", "INSERT INTO role VALUES ('3f2b8c1e7a4d4e6f9b0a1c2d3e4f5a6b');"],
    ["a.yml", "passphrase: ${KEY_PASSPHRASE}"],
    ["a.yml", "auth: true"],
    ["a.yml", "cert: /etc/ssl/acme/server.crt"],
    ["a.yml", "token-expiration: 3600"],
    ["a.yml", "passwordEncoder: bcrypt"],
    ["a.yml", "author: Alice"],
    ["a.yml", "auth.host: auth1.example.com:8080"],
    ["a.yml", "token-uri: auth.example.com/oauth2/token"],
    ["a.yml", "signature-algorithm: SHA256withRSA"],
    ["a.yml", "access-token-validity: PT15M30S"],
    ["a.yml", "cert-manager: v1.14.2"],
    ["a.yml", "secret-name: acme-tls-2024"],
    ["pom.xml", "<auth.version>2.5.1.RELEASE</auth.version>"],
    ["build.gradle", "implementation 'com.auth0:java-jwt:4.4.0'"],
    ["nginx.conf", "fastcgi_pass php8:9000;"],
    ["nginx.conf", "uwsgi_pass php8:9000;"],
    ["a.yml", "auth-type: oauth2"],
    ["a.yml", "url: redis://:8080/path@v2"],
    ["a.sql", "  password varchar(255) NOT NULL,"],
    ["a.sql", "  password VARCHAR2(255),"],
    ["a.md", "| password | string | yes |"],
    ["a.md", "The password is sent by email."],
    ["a.sh", "docker run -u 1000:1000 acme"],
    ["ci.yml", `      uses: acme/checkout@${COMMIT_40} # v7.0.1`],
    ["package-lock.json", '"minipass": "^7.1.2",'],
    ["package-lock.json", '"fs-minipass": "3.0.3",'],
  ])("%s keeps %s next to another credential", (path, line) => {
    expect(filtered(path, [TRIGGER, line])).toEqual([REDACTED_LINE, line]);
    const patch = `@@ -1 +1 @@\n+${line}`;
    expect(filterPatch(path, patch).text).toBe(patch);
  });

  it.each([
    ["a.yml", `x: acme${COMMIT_40}`],
    ["a.yml", `x: acme@${COMMIT_40}${RANDOM_40}`],
    ["a.yml", `token: acme@${COMMIT_40}`],
    ["a.yml", "mini-pass: ^7.1.2"],
  ])("%s hides %s, which is no pinned commit or package", (path, line) => {
    expect(filtered(path, [TRIGGER, line])).toEqual([
      REDACTED_LINE,
      REDACTED_LINE,
    ]);
    expectHiddenEverywhere(path, [line], [0]);
  });

  it("hides strict keys whose value is on another line", () => {
    const lines = [TRIGGER, "passphrase: |", "  correct horse", "port: 1"];
    expect(filtered("a.yml", lines)).toEqual(hiding(lines, [0, 2]));
  });

  it("hides the password column of a table", () => {
    const lines = [
      TRIGGER,
      "| User | Password | Role |",
      "|------|----------|------|",
      "| acme | `rahasia` | admin |",
      "| beta | - | viewer |",
      "",
      "| User | Role |",
    ];
    expect(filtered("a.md", lines)).toEqual(hiding(lines, [0, 3]));
    const csv = ["user,password", "acme,rahasia", "beta,"];
    expect(filtered("a.csv", [...csv, `x,${TRIGGER}`])).toEqual(
      hiding([...csv, "x"], [1, 3])
    );
  });

  it("hides the rows of an insert into a password column", () => {
    const lines = [
      `-- ${TRIGGER}`,
      "INSERT INTO app_user (id, password)",
      "VALUES",
      "  (1, 'rahasia'),",
      "  (2, 'rahasia');",
      "INSERT INTO role (id, name) VALUES (1, 'admin');",
    ];
    expect(filtered("a.sql", lines)).toEqual(hiding(lines, [0, 3, 4]));
  });

  it("only hides literals in code", () => {
    const lines = [
      'String password = "hunter2hunter2";',
      "String salt = config.getSalt();",
      'config.setPassphrase("hunter2");',
      'values.put("password", "hunter2");',
      `String other = "${RANDOM_40}";`,
      "return repository.findByMemberIdAndPeriodAndStatusOrderByIdDesc(id);",
    ];
    expect(filtered("A.java", lines)).toEqual(hiding(lines, [0, 2, 3, 4]));
  });
});

// Every form a security review found readable next to another credential.
describe("filterFile: forms only a file with a credential hides", () => {
  const trigger = (path: string) =>
    fileKind(path) === "code" ? 'password = "zz9zz9zz9";' : HIT;
  const patchOf = (path: string, lines: string[]) =>
    filterPatch(path, ["@@ -1,9 +1,9 @@", ...lines].join("\n"))
      .text.split("\n")
      .slice(1);
  const numbered = (hidden: number[], lines: string[]) =>
    lines.flatMap((line, i) => (hidden.includes(i) ? [`${i}: ${line}`] : []));
  const shown = (lines: string[], text: string[]) =>
    lines.flatMap((line, i) =>
      text[i]?.endsWith(REDACTED_LINE) ? [] : [`${i}: ${line}`]
    );

  /** Hidden next to a credential and in patches, and readable without one. */
  const leaks = (path: string, lines: string[], hidden: number[]) => {
    expect(filtered(path, lines), "clean file").toEqual(lines);
    const hit = filtered(path, [trigger(path), "", ...lines]).slice(2);
    expect(shown(lines, hit as string[]), "next to a hit").toEqual(
      shown(lines, hiding(lines, hidden))
    );
    const readable = (text: string[]) =>
      shown(lines, text).filter((line) =>
        numbered(hidden, lines).includes(line)
      );
    const added = patchOf(
      path,
      lines.map((line) => `+${line}`)
    );
    expect(readable(added), "added patch").toEqual([]);
    for (const i of hidden) {
      const at = lines.slice(0, i).length;
      const changed = lines.flatMap((line, n) =>
        n === i ? [`-${line}`, `+${line}`] : [` ${line}`]
      );
      const text = patchOf(path, changed).slice(at, at + 2);
      expect(text, "changed patch").toEqual([
        `-${REDACTED_LINE}`,
        `+${REDACTED_LINE}`,
      ]);
    }
  };

  /** Readable in a clean file, next to a credential, and in a patch. */
  const reads = (path: string, line: string, inPatch = true) => {
    const lines = line.split("\n");
    expect(filtered(path, lines), "clean file").toEqual(lines);
    const hit = [trigger(path), "", ...lines];
    expect(filtered(path, hit), "next to a hit").toEqual(hiding(hit, [0]));
    if (!inPatch) return;
    const added = lines.map((text) => `+${text}`);
    expect(patchOf(path, added), "patch").toEqual(added);
  };

  it.each([
    ["a.ts", 'const db = { password: process.env.DB_PASSWORD || "hunter2x" };'],
    ["a.ts", 'const db = { password: process.env.DB_PASSWORD ?? "hunter2x" };'],
    [
      "a.ts",
      'const db = { password: process.env.DB_PASSWORD || "hunterpass" };',
    ],
    ["a.ts", 'process.env.JWT_SECRET ||= "hunter2x";'],
    ["a.ts", 'process.env.JWT_SECRET ??= "hunterpass";'],
    [
      "a.ts",
      'const dsn = "sqlserver://db:1433;user=sa;password=hunter2x;a=b";',
    ],
    [
      "a.ts",
      'await add({ email: "a@b.c", password: await hash("hunter2x") });',
    ],
    ["a.ts", "foo(); // password: hunter2x"],
    ["a.ts", "foo(); /* password: hunter2x */ bar();"],
    [
      "A.java",
      'static final String URL = "jdbc:mysql://db/a?user=b&password=hunter2x";',
    ],
    [
      "A.java",
      '@TestPropertySource(properties = {"spring.datasource.password=hunter2x"})',
    ],
    ["A.java", 'String password = env != null ? env : "hunter2x";'],
    ["A.java", 'String password = new String("hunter2x");'],
    [
      "A.java",
      'String password = Objects.requireNonNullElse(env, "hunter2x");',
    ],
    ["A.java", 'registry.add("spring.datasource.password", () -> "hunter2x");'],
    ["A.kt", 'val password = System.getenv("DB_PASSWORD") ?: "hunter2x"'],
    ["A.kt", 'val password = """hunter2x"""'],
    ["a.cs", 'var c = "Server=db;User Id=sa;Password=hunter2x;";'],
    ["a.cs", 'var password = @"hunter2x";'],
    ["a.go", 'password := []byte("hunter2x")'],
    ["a.go", 'dsn := "host=db user=app password=hunter2x"'],
    ["a.go", "passphrase := `hunter2x`"],
    ["a.py", 'SECRET_KEY = b"hunter2x"'],
    ["a.py", 'SECRET_KEY = rb"hunterpass"'],
    ["a.py", "DB_PASSWORD = f'hunter2x'"],
    ["a.py", 'DB_PASSWORD = os.getenv("DB_PASSWORD", "hunterpass")'],
    ["a.py", 'DB_PASSWORD = os.environ.get("DB_PASSWORD") or "hunter2x"'],
    ["a.py", 'connect("host=db user=app password=hunter2x dbname=x")'],
    ["a.php", "'password' => env('DB_PASSWORD', 'hunterpass'),"],
    ["a.ts", 'await page.getByLabel("Password").fill("hunter2x");'],
    ["a.ts", 'await page.fill("#password", user.a ?? "hunter2x");'],
    ["a.py", 'requests.get(url, auth=("acme", "hunter2x"))'],
    ["a.py", "auth = ('acme', 'hunter2x')"],
    ["A.java", 'given().auth().basic("acme", "hunter2x")'],
    ["A.java", 'headers.setBasicAuth("acme", "hunter2x");'],
    ["A.java", 'headers.setBasicAuth(user, "hunter2x");'],
    ["A.java", 'new UsernamePasswordCredentials("acme", "hunter2x");'],
    ["a.yml", "password: $uper5ecret!"],
    ["a.sql", "UPDATE account SET passphrase = N'hunter2x';"],
    [
      "a.yml",
      'test: ["CMD-SHELL", "/opt/bin/sqlcmd -C -S db -U sa -P hunter2x -Q \'x\'"]',
    ],
    ["a.sh", 'sqlcmd -S db -U sa -P "hunter2x"'],
    ["a.sh", "bcp a.b out f -S db -U sa -Phunter2x"],
    ["a.yml", 'test: ["CMD", "valkey-cli", "-a", "hunter2x", "ping"]'],
    ["a.sh", "redis-cli -h db -a hunter2x ping"],
    [
      "a.yml",
      'test: ["CMD", "mysqladmin", "ping", "-h", "db", "-uroot", "-phunter2x"]',
    ],
    ["a.yml", "test: ['CMD', 'mariadb-admin', 'ping', '-phunterpass']"],
    ["a.sh", 'echo "hunter2x" | docker login -u ci --password-stdin reg'],
    [
      "a.sh",
      "printf '%s' hunterpass | sudo docker login --password-stdin -u ci",
    ],
  ])("%s: %s", (path, line) => {
    leaks(path, [line, "z = 1"], [0]);
  });

  it.each<[string, string[], number[]]>([
    [
      "A.java",
      ['String y = """', "  spring:", "    passphrase: hunterpass", '  """;'],
      [2],
    ],
    ["a.ts", ["const s = `", "app.passphrase=hunterpass", "`;"], [1]],
    ["a.py", ['"""', "passphrase: hunterpass", '"""'], [1]],
    ["a.ts", ["/*", "  passphrase: hunterpass", "*/"], [1]],
    [
      "a.ts",
      [
        "const re = /[`'\"]/;",
        "const s = `",
        "app.passphrase=hunterpass",
        "`;",
      ],
      [2],
    ],
    ["a.yml", ["args:", "  - --password", "  - hunterpass", "  - --port"], [2]],
    [
      "a.json",
      ["[", '  "--db-password",', '  "hunterpass",', '  "x"', "]"],
      [2],
    ],
    [
      "a.tf",
      [
        'variable "db_password" {',
        "  type    = string",
        '  default = "hunterpass"',
        "}",
      ],
      [2],
    ],
    ["a.tf", ['variable "db_password" { default = "hunterpass" }'], [0]],
    ["a.sh", ["sqlcmd -S db \\", "  -U sa \\", "  -P hunter2x"], [2]],
    [
      "a.sh",
      ["mysqldump -h db \\", "  -u acme \\", "  -phunterword \\", "  acme"],
      [2],
    ],
    ["a.md", ["redis-cli -h db \\", "-a hunterpass \\", "ping"], [1]],
    [
      "a.sh",
      ['echo "hunter2x" | \\', "  docker login -u ci --password-stdin reg"],
      [0],
    ],
    [
      "a.sh",
      [`mysql ${"-v \\\n".repeat(40)}`, "  -phunter2x"].join("").split("\n"),
      [40],
    ],
  ])("%s: %j", (path, lines, hidden) => {
    leaks(path, lines, hidden);
  });

  it.each([
    ["A.java", 'props.put("mail.password", "hunterpass");'],
    ["A.java", 'throw new Error("The password must have 8 characters");'],
    ["a.ts", 'type={showPassword ? "text" : "password"}'],
    ["a.ts", "const s = `Bearer ${token}`;"],
    ["a.ts", 'if (token === null) throw new Error("e1-missing");'],
    ["a.yml", "password: $DB_PASSWORD"],
    ["a.yml", "password: $DB_HOST/$DB_NAME"],
    ["a.yml", 'command: sqlcmd -S db -U sa -P "$SA_PASSWORD"'],
    ["a.yml", 'test: ["CMD", "valkey-cli", "-a", "${CACHE_PASSWORD}", "ping"]'],
    [
      "a.sh",
      'echo "$REGISTRY_TOKEN" | docker login -u ci --password-stdin reg',
    ],
    ["a.sh", "echo done | tee log"],
    ["a.yml", "args:\n  - --password\n  - $(DB_PASSWORD)"],
    ["a.yml", "args:\n  - --password\n  - --port"],
    ["a.yml", 'test: ["CMD", "mysql", "-uroot", "-p$DB_PASSWORD"]'],
    ["a.yml", 'command: ["mysql", "-p", "-h", "db"]'],
    ["a.sh", 'sqlcmd -S db \\\n  -U sa \\\n  -P "$SA_PASSWORD"'],
    ["a.sh", "docker login reg && \\\n  docker run \\\n  -p 8080:80 acme"],
    ["a.sh", "mysql -h db\ndocker run \\\n  -phunter2x"],
    ["a.ts", 'a = {\n  password: b,\n  name: "acme-1a",\n}'],
    ["a.ts", 'setPassword(b);\nlog("acme-1a");'],
    ["A.java", 'String a = b + "?token=" + token\n  + "&type=a1";'],
    ["a.ts", 'switch (a) {\n  case TOKEN:\n    b = "acme-1a";\n}'],
    ["a.ts", 'const token = a\n  .b()\n  .c()\n  .d("acme-1a");'],
    ["a.tf", 'variable "db_host" {\n  default = "db1.example.com"\n}'],
    ["a.tf", 'variable "db_password" {\n  type = string\n}\nx = "a1b2c3"'],
  ])("%s keeps %j", (path, line) => {
    reads(path, line);
  });

  it.each([
    ["A.java", 'query("select a from b where token = :token and pw = ?1");'],
    ["a.py", 'if token: kind = "refresh"'],
    ["a.ts", "const a = { password: `${user}-${name}` };"],
    ["a.ts", 'const secret = process.env.SECRET ?? "";'],
    ["A.java", 'String token = getToken(user, "refresh");'],
    ["A.java", "String token = request.getToken();"],
    ["a.py", 'elif a and token: kind = "refresh"'],
    ["a.py", 'while token: kind = "refresh"'],
    ["A.java", 'case PASSWORD, TOKEN: type = "refresh";'],
  ])("%s keeps the code %s in a file", (path, line) => {
    // The config rules read what follows a name as a value in patches.
    reads(path, line, false);
  });

  it("hides a value on the line below its type", () => {
    for (const [path, ...lines] of [
      ["a.ts", "const password: string", '  = "hunter2x";', "z"],
      ["a.ts", "const token: string | null", "  = 'hunterpass' +", '  "x";'],
      ["A.kt", "val password: String?", '    = "hunterpass"', "z"],
    ] as [string, ...string[]][]) {
      const hidden = lines.flatMap((line, i) => (/["']/.test(line) ? [i] : []));
      expect(filtered(path, lines)).toEqual(hiding(lines, hidden));
      expectHiddenEverywhere(path, lines, hidden);
    }
    const java = ["String password", '    = "hunter2x";'];
    expect(filtered("A.java", java)).toEqual(java);
    expect(filtered("A.java", [...java, 'token = "zz9zz9zz9";'])).toEqual([
      "String password",
      REDACTED_LINE,
      REDACTED_LINE,
    ]);
    const kept = ["const token: string", '  == "abcdef";'];
    expect(filtered("a.ts", kept)).toEqual(kept);
  });

  it("reads a backtick as a quote in a command", () => {
    const command = (text: string) =>
      text.replaceAll("c_url", ["cu", "rl"].join(""));
    for (const text of [
      "c_url -H `a;b` -u acme:hunter2 https://example.com",
      "c_url -u `acme:hunter2` https://example.com",
      "Run `c_url -H 'a' x` or `c_url -u acme:hunter2 x`",
    ]) {
      const lines = ["a", command(text)];
      expect(filtered("a.md", lines)).toEqual(hiding(lines, [1]));
      expectHiddenEverywhere("a.md", lines, [1]);
    }
    for (const text of [
      "Run `c_url https://example.com`; `docker run -u acme:staff x`",
      "c_url -u acme:`cat /run/pw` https://example.com",
    ]) {
      const lines = [command(text)];
      expect(filtered("a.md", lines)).toEqual(lines);
    }
  });

  it("hides T-SQL passwords without another credential", () => {
    const lines = [
      "CREATE LOGIN acme WITH PASSWORD = N'hunter2x';",
      "ALTER LOGIN sa WITH PASSWORD=N'hunterpass';",
    ];
    expect(filtered("a.sql", lines)).toEqual(hiding(lines, [0, 1]));
    for (const value of [
      "$(PASSWORD)",
      "${PASSWORD}",
      "<password>",
      "' + @a",
    ]) {
      const line = `CREATE LOGIN beta WITH PASSWORD = N'${value}';`;
      expect(filtered("a.sql", [line])).toEqual([line]);
    }
    expectHiddenEverywhere("a.sql", lines, [0, 1]);
    const code = `run("${lines[0]}")`;
    expect(filtered("a.py", [code])).toEqual([REDACTED_LINE]);
  });

  const word = (length: number) => RANDOM_40.slice(0, length);
  const digits = "1234567890".repeat(2);
  it.each([
    [
      "Slack",
      ["https://hooks.slack", ".com/services/T02AB3CDE/B04FG5HIJ/"],
      24,
    ],
    ["Discord", ["https://discord", `.com/api/web`, `hooks/${digits}/`], 40],
    ["GitLab", ["gl", "pat-"], 20],
    ["Stripe", ["sk_", "live_"], 24],
    ["npm", ["np", "m_"], 36],
    ["Google", ["GOC", "SPX-"], 28],
  ])("hides a %s token in any file", (_name, prefix, length) => {
    const line = `a = "${prefix.join("")}${word(length)}"`;
    for (const path of ["a.yml", "a.md", "a.ts"]) {
      expect(filtered(path, ["a", line])).toEqual(["a", REDACTED_LINE]);
      expectHiddenEverywhere(path, ["a", line], [1]);
    }
    // A placeholder, as in the documentation of a service.
    const sample = `a = "${prefix.join("")}${"X".repeat(length)}"`;
    expect(filtered("a.md", [sample])).toEqual([sample]);
  });

  it("hides a SendGrid key in any file", () => {
    const line = ["key ", "S", "G.", word(22), ".", word(40), "abc"].join("");
    expect(filtered("a.md", [line])).toEqual([REDACTED_LINE]);
    expectHiddenEverywhere("a.md", [line], [0]);
  });

  it("finds a token at the end of a long path", () => {
    const url = "https://intranet.example.com/integration/callback/notify/";
    leaks("a.yml", [`url: ${url}${word(24)}`, "z: 1"], [0]);
    leaks("a.ts", [`const url = "${url}${word(24)}";`, "z"], [0]);
    reads("a.yml", `url: ${url}member-contribution-report/2026-01-31/v2`);
  });

  it("hides the rows of a long insert", () => {
    const rows = Array.from({ length: 700 }, (_, i) => `('u${i}', 'abcdef'),`);
    const lines = [
      `-- ${HIT}`,
      "INSERT INTO role (name) VALUES ('a')",
      "GO",
      "INSERT INTO account (name, password) VALUES",
      ...rows,
      "('z', 'abcdef');",
      "INSERT INTO role (name) VALUES ('b');",
    ];
    const hidden = Array.from({ length: 701 }, (_, i) => i + 4);
    expect(filtered("a.sql", lines)).toEqual(hiding(lines, [0, ...hidden]));
    expectHiddenEverywhere("a.sql", lines, hidden);
  });

  it.each([
    ["\r", "password:\r  hunter2x\rb: 2"],
    ["\u00a0", "password:\u00a0hunter2x"],
    ["\u2028", "password:\u2028hunter2x"],
    ["\u200b", "password\u200b: hunter2x"],
    ["\u200b in the name", "pass\u200bword: hunter2x"],
  ])("reads past the separator %j", (_name, line) => {
    const text = `a: 1\r\n${line}\r\nb: 2`;
    for (const path of ["a.yml", "a.md"]) {
      expect(filterFile(path, text)).toEqual({
        verdict: "allowed",
        text: `a: 1\r\n${REDACTED_LINE}\r\nb: 2`,
        redacted: 1,
      });
      expect(filterPatch(path, `@@ -1 +1 @@\n+${line}\r\n b`).text).toBe(
        `@@ -1 +1 @@\n+${REDACTED_LINE}\r\n b`
      );
    }
    const clean = "a:\u00a01\r\u200bb\u2028c\r\n";
    expect(filterFile("a.yml", clean)).toMatchObject({ text: clean });
  });

  it("reads past a NUL far into a file", () => {
    const wide = [..."password: hunter2x"].map((c) => `${c}\0`).join("");
    const text = `#${"x".repeat(9000)}\n${wide}\n\0b\0`;
    expect(filterFile("a.yml", text)).toMatchObject({
      text: `#${"x".repeat(9000)}\n${REDACTED_LINE}\n\0b\0`,
    });
    expect(filterFile("a.yml", wide)).toEqual({ verdict: "withheld" });
  });

  it("reads each hunk of a code patch anew", () => {
    const patch = [
      "@@ -1,2 +1,2 @@",
      " const a = `",
      "+const secret = 'zz9zz9zz9';",
      "@@ -20,3 +20,4 @@",
      " const b = `",
      "+app.passphrase=hunterpass",
      " `;",
    ];
    const { text } = filterPatch("a.ts", patch.join("\n"));
    expect(text.split("\n")).toEqual(
      patch.map((line) => (line.startsWith("+") ? `+${REDACTED_LINE}` : line))
    );
  });

  it("hides long random words in patches of code", () => {
    const lines = ["const a = 1;", `const b = "${RANDOM_40}";`, KEY_BODY];
    expect(filtered("a.ts", lines)).toEqual(lines);
    expect(
      patchOf(
        "a.ts",
        lines.map((line) => ` ${line}`)
      )
    ).toEqual([" const a = 1;", ` ${REDACTED_LINE}`, ` ${REDACTED_LINE}`]);
  });

  it("closes a text with too many lines", () => {
    const text = `password: hunter2x${"\n".repeat(300_001)}`;
    expect(filterFile("a.yml", text)).toEqual({ verdict: "withheld" });
    expect(filterFile("a.yml", text.slice(0, 200_000))).toMatchObject({
      verdict: "allowed",
    });
    const patch = `@@ -1 +1 @@\n${"+\n".repeat(300_001)}+x`;
    expect(filterPatch("a.yml", patch).text).toMatch(
      `+${REDACTED_LINE}\n+${REDACTED_LINE}`
    );
  });
});

describe("filterFile: a hidden value on other lines", () => {
  const patchOf = (path: string, lines: string[]) =>
    filterPatch(path, ["@@ -1,9 +1,9 @@", ...lines].join("\n"))
      .text.split("\n")
      .slice(1);

  /** The lines with hunter2x are hidden, and no other. */
  const repeats = (path: string, lines: string[]) => {
    const hidden = lines.flatMap((line, i) =>
      line.includes("hunter2x") ? [i] : []
    );
    const hit = fileKind(path) === "code" ? 'password = "zz9zz9zz9";' : HIT;
    expect(filtered(path, [...lines, "", hit])).toEqual(
      hiding([...lines, "", hit], [...hidden, lines.length + 1])
    );
    // The value on one side of a patch, and what repeats it on the other.
    for (const [first, rest] of ["-+", "+-", " +"]) {
      const sign = (i: number) => (i === hidden[0] ? first : rest) ?? "";
      const patch = lines.map(
        (line, i) => (hidden.includes(i) ? sign(i) : " ") + line
      );
      const text = patchOf(path, patch);
      const left = hidden.filter((i) => !text[i]?.endsWith(REDACTED_LINE));
      expect(left, `patch ${first}${rest}`).toEqual([]);
    }
  };

  it.each<[string, string[]]>([
    ["a.yml", ["password: hunter2x", "note: login with hunter2x now", "a: b"]],
    ["a.yml", ["a: db;hunter2x;x", "password: hunter2x", "a: hunter2"]],
    ["a.yml", ["password: hunter2x", "url: x://db/a?b=c&d=hunter2x&e=f"]],
    ["a.yml", ["password: hunter2x", 'x: ["-a", "hunter2x"]', "y: hunter2 xy"]],
    ["a.sh", ["password=hunter2x", "7z x -phunter2x a.7z", "x -bhunter2 y"]],
    ["a.yml", ["password: hunter2x", 'x: ["-Phunter2x"]', "y: '-whunter2x'"]],
    ["a.yml", ["url: x://acme:hunter2x@db/a", "mongo -p hunter2x", "x: db"]],
    ["a.yml", ["password:", "  hunter2x", "x: hunter2x"]],
    ["a.md", ["    c_url -u acme:hunter2x example.com", "- acme / hunter2x"]],
    ["a.sh", ["mysql -u acme -phunter2x db", "app -c acme/hunter2x@db"]],
    ["a.yml", ["- name: DB_PASSWORD", "  value: hunter2x", "x: a/hunter2x/b"]],
    ["a.yml", ["password: ${DB_PASSWORD:hunter2x}", "x: hunter2x"]],
    ["a.yml", ["x: a?password=hunter2x&b=c", "x: hunter2x"]],
    ["a.xml", ["<password>hunter2x</password>", "<a>hunter2x</a>", "<b/>"]],
    ["a.xml", ["<password>", "  hunter2x", "</password>", "<a>hunter2x</a>"]],
    ["a.sql", ["ALTER USER a WITH PASSWORD = N'hunter2x';", "-- hunter2x"]],
    [
      "a.md",
      [
        "password: `hunter2x`",
        "- Login: acme / hunter2x",
        "Sign in with the default password (`hunter2x`).",
        "sqlplus acme/hunter2x@db",
        "The password is sent by email.",
      ],
    ],
    [
      "a.md",
      ["| User | Password |", "|---|---|", "| acme | hunter2x |", "x hunter2x"],
    ],
    [
      "a.sql",
      [
        "INSERT INTO account (id, name, password)",
        "VALUES (1, 'acme1a', 'hunter2x');",
        "-- hunter2x",
        "-- acme1a",
      ],
    ],
    ["a.ts", ['const password = "hunter2x";', 'login("acme1a", "hunter2x");']],
    [
      "a.ts",
      [
        'a = { password: env.A || "hunter2x", mail: "acme1a@example.com" };',
        'login("acme1a@example.com");',
        'const s = "a\\nhunter2x\\n";',
      ],
    ],
  ])("%s: %j", (path, lines) => {
    repeats(
      path,
      lines.map((line) => line.replace("c_url", "curl"))
    );
  });

  it("hides a value with symbols, and only as a whole token", () => {
    const value = "%h.u+n(t)2*x!";
    const lines = [
      `password: "${value}"`,
      `x: a=${value};b`,
      `x: ${value.slice(0, -1)}`,
      "x: %h.u+n(t)2*",
      "x: hun",
    ];
    expect(filtered("a.yml", lines)).toEqual(hiding(lines, [0, 1]));
  });

  it.each([
    ["Hunt!-page2x", "x: a\\nHunt!-page2x b"],
    ["Hunt!\\nage2x", "x: -pHunt!\\nage2x b"],
  ])("finds %s, which holds what is glued to others, in %s", (value, line) => {
    const lines = [`password: ${value}`, line, "x: Hunt"];
    expect(filtered("a.yml", lines)).toEqual(hiding(lines, [0, 1]));
    const patch = `@@ -1 +1 @@\n-${lines[0]}\n+${line}`;
    expect(filterPatch("a.yml", patch).text).toBe(
      `@@ -1 +1 @@\n-${REDACTED_LINE}\n+${REDACTED_LINE}`
    );
  });

  it.each([
    ["password: admin", "user: admin"],
    ["password: postgres", "image: postgres:18"],
    ["password: changeme", "note: changeme"],
    ["password: hunt2", "x: hunt2"],
    ["password: secret_key", "x: secret_key"],
    ["password: ${DB_PASSWORD}", "x: ${DB_PASSWORD}"],
    ["password: 123456", "x: 123456"],
    ["password: hunter2x", "x: hunter2xy"],
    ["password: hunter2x", "x: ahunter2x"],
    ["password: hunter2x", "x: hunter 2x"],
  ])("does not follow %s to %s", (first, second) => {
    const [, line] = filtered("a.yml", [`# ${HIT}\n${first}`, second]).slice(
      1
    ) as string[];
    expect(line).toBe(second);
  });

  it.each([
    'password: "Pa$$w0rd1"',
    "password: Pa$$w0rd1",
    "password: $$w0rd12",
    "password: Pa$w0rd1",
  ])("follows the dollar signs of %s", (line) => {
    const lines = [line, `x: ${line.replace(/^\S+ |"/g, "")} y`, "x: Pa"];
    expect(filtered("a.yml", lines)).toEqual(hiding(lines, [0, 1]));
  });

  it("does not follow a reference with an escaped dollar sign", () => {
    const lines = ["password: $$DB_PASSWORD_1", "x: $$DB_PASSWORD_1"];
    expect(filtered("a.yml", lines)[1]).toBe(lines[1]);
  });

  it("reads thousands of values in about one pass", () => {
    const values = Array.from({ length: 20_000 }, (_, i) => `hunter${i}x`);
    const text = [
      ...values.map((value) => `password: ${value}`),
      ...values.map((value) => `x: a ${value} b`),
      ...values.map((value) => `x: a ${value}y b`),
    ];
    const start = Date.now();
    const result = filterFile("a.yml", text.join("\n"));
    expect(Date.now() - start).toBeLessThan(5000);
    expect(result).toMatchObject({ verdict: "allowed", redacted: 40_000 });
  }, 30_000);

  it("fails closed when values share their start in many lengths", () => {
    const value = (length: number) => `a1${"!b".repeat(length)}`;
    const lines = [
      ...Array.from({ length: 1500 }, (_, i) => `password: ${value(i + 3)}`),
      ...Array(100).fill(`x: ${"a1!".repeat(6000)}`),
    ];
    const start = Date.now();
    expect(filterFile("a.yml", lines.join("\n")).verdict).toBe("withheld");
    expect(Date.now() - start).toBeLessThan(10_000);
  }, 30_000);
});

describe("filterFile: files that stay closed", () => {
  it.each([
    [".env", "A=1"],
    ["secrets/app.yml", "a: 1"],
    ["config/credentials.json", "{}"],
    ["logo.png", "PNG\0"],
    [
      "beans.xml",
      `<bean>\n<property name="password"${"\n".repeat(60)}value="hunter2hunter2"/>\n</bean>`,
    ],
  ])("withholds %s", (path, content) => {
    expect(filterFile(path, content)).toEqual({ verdict: "withheld" });
  });

  it("withholds seed SQL over 1 MiB", () => {
    const MiB = 1024 * 1024;
    expect(filterFile("db/seed/a.sql", "x", MiB + 1)).toEqual({
      verdict: "withheld",
    });
    expect(filterFile("db/seed/a.sql", "x", MiB).verdict).toBe("allowed");
    expect(isSeedSqlPath("db/seed/a.sql")).toBe(true);
    expect(isSeedSqlPath("db/a.sql")).toBe(false);
  });

  it("has a version above the unversioned snapshots", () => {
    expect(FILTER_VERSION).toBe(3);
  });

  it("stays fast on hostile input", () => {
    const n = 19_000;
    const lines = [
      "password: hunter2hunter2",
      `password${" ".repeat(n)}x`,
      "a:".repeat(n / 2),
      "auth:".repeat(n / 5),
      'token="'.repeat(n / 7),
      "a".repeat(n),
      "mysql ".repeat(n / 6),
      "://:".repeat(n / 4),
      "-----BEGIN ".repeat(1000),
      ...Array.from({ length: 5000 }, () => "- name: DB_PASSWORD"),
      ...Array.from({ length: 5000 }, (_, i) => `${" ".repeat(i % 40)}token:`),
      ...Array.from({ length: 5000 }, () => 'token: "x'),
    ];
    const start = Date.now();
    filterFile("a.yml", lines.join("\n"));
    filterPatch("a.yml", `@@ -1 +1 @@\n+${lines.join("\n+")}`);
    expect(Date.now() - start).toBeLessThan(15_000);
  }, 60_000);

  // Sizes that take minutes when each key walks its whole tail again, against
  // a limit far above what one pass needs, also on a slow machine.
  it.each([
    ["a.properties", "token=a\\\n".repeat(100_000)],
    ["a.sh", "TOKEN=a\\\n".repeat(100_000)],
    ["a.yml", nested("token: |", 2500)],
    ["a.yml", nested("token:", 2500)],
    ["a.yml", nested("token: a", 2500)],
    ["a.yml", `${nested("token:", 1000)}${"\n".repeat(500_000)}`],
    ...[
      ...["<password ", "<password=", "<token a=1 ", '<password "'],
      ...['<password a="', "<password a='<token b=\"", "<value>\n"],
    ].map((tag): [string, string] => [
      "a.xml",
      `${tag.repeat(1900)}\n`.repeat(100),
    ]),
  ])(
    "reads long continuations in %s once (%#)",
    (path, text) => {
      const start = Date.now();
      filterFile(path, text);
      filterPatch(path, `@@ -1 +1 @@\n+${text.replaceAll("\n", "\n+")}`);
      expect(Date.now() - start).toBeLessThan(15_000);
    },
    60_000
  );

  // Every name reads the twenty long lines around it again.
  const COSTLY = `name: token\n${`${"x".repeat(500)}\n`.repeat(19)}`;
  const costly = `${"name: token\n".repeat(400)}${COSTLY.repeat(3)}`;

  it("fails closed when a text takes too much work", () => {
    const hostile = "name: token\n".repeat(5000);
    expect(filterFile("a.yml", hostile)).toEqual({ verdict: "withheld" });
    // The limit follows the length, and an ordinary text stays below it.
    expect(filterFile("a.yml", costly).verdict).toBe("allowed");

    const patch = `--- a/a.yml\n+++ b/a.yml\n@@ -1 +1 @@\n+${hostile.trimEnd().replaceAll("\n", "\n+")}`;
    const result = filterPatch("a.yml", patch);
    const [from, to, header, ...rest] = result.text.split("\n");
    expect([from, to]).toEqual(["--- a/a.yml", "+++ b/a.yml"]);
    expect(header).toBe(`@@ -1 +1 @@ ${REDACTED_LINE}`);
    expect(new Set(rest)).toEqual(new Set([`+${REDACTED_LINE}`]));
    expect(rest).toHaveLength(5000);
  });

  const steps = (count: number, text: string) =>
    Array.from({ length: count }, (_, i) => " ".repeat(i + 1) + text);

  it.each([
    ["a.xml", ["<password>", ...Array(50_000).fill("<value>")]],
    ["a.yml", ["password:", ...steps(150, "{")]],
    ["a.yml", ["password:", ...steps(150, "value:")]],
  ])("fails closed on values nested too deep in %s", (path, lines) => {
    expect(filterFile(path, lines.join("\n"))).toEqual({
      verdict: "withheld",
    });
    const patch = ["@@ -1 +1 @@", ...lines.map((line) => `+${line}`)];
    const [, ...rest] = filterPatch(path, patch.join("\n")).text.split("\n");
    expect(new Set(rest)).toEqual(new Set([`+${REDACTED_LINE}`]));
  });

  it.each([
    ["a.xml", ["<password>", ...Array(40).fill("<value>"), "hunter2"]],
    ["a.yml", ["password:", ...steps(40, "{"), `${" ".repeat(50)}hunter2`]],
    [
      "a.yml",
      ["password:", ...steps(40, "value:"), `${" ".repeat(50)}hunter2`],
    ],
  ])("hides a value nested below the limit in %s", (path, lines) => {
    expect(filtered(path, lines)).toEqual(hiding(lines, [41]));
    expectHiddenEverywhere(path, lines, [41]);
  });
});

// Menara's own files, none with a credential, as files and as added patches.
describe("ordinary files stay readable", () => {
  // [path, most lines hidden in the file, most lines hidden in the patch]
  it.each([
    [".github/workflows/ci.yml", 4, 4],
    [".github/workflows/release.yml", 3, 3],
    ["Dockerfile", 0, 0],
    ["compose.yaml", 9, 9],
    ["ops/install/update.sh", 0, 4],
    ["lib/assistant/snapshot.ts", 0, 1],
    ["lib/assistant/versions.ts", 0, 1],
    ["lib/queue.ts", 0, 2],
    ["lib/services.ts", 0, 5],
  ])("%s", (path, inFile, inPatch) => {
    // The limits are close to what is hidden today: dummy values, references
    // to secret variables, words such as "token" in code. When one fails, look
    // at the hidden lines first. Raise it only when each of them is justified,
    // because the file gained such a line; else a rule hides too much.
    const text = readFileSync(join(process.cwd(), path), "utf8");
    const lines = text.trimEnd().split("\n");
    const hidden = (output: string[]) =>
      lines.filter((line, i) => output[i] !== line);
    const file = filtered(path, lines);
    expect(file).not.toBe("withheld");
    const inIt = hidden(file as string[]);
    expect(inIt.length, inIt.join("\n")).toBeLessThanOrEqual(inFile);
    const patch = `@@ -0,0 +1,${lines.length} @@\n+${lines.join("\n+")}`;
    const added = filterPatch(path, patch).text.split("\n").slice(1);
    const inPatchLines = hidden(added.map((line) => line.slice(1)));
    expect(inPatchLines.length, inPatchLines.join("\n")).toBeLessThanOrEqual(
      inPatch
    );
  });
});

describe("filterPatch", () => {
  const patch = (path: string, lines: string[], hidden: number[]) => {
    const result = filterPatch(path, lines.join("\n"));
    expect(result.text.split("\n")).toEqual(
      lines.map((line, i) =>
        hidden.includes(i)
          ? `${/^[-+ ]/.test(line) ? line[0] : ""}${REDACTED_LINE}`
          : line
      )
    );
    expect(result.redacted).toBe(hidden.length);
  };

  it("hides a credential on both sides and keeps the diff well-formed", () => {
    patch(
      "a.yml",
      [
        "diff --git a/a.yml b/a.yml",
        `index ${"0a1b2c3d".repeat(5)}..${"1b2c3d4e".repeat(5)} 100644`,
        "--- a/a.yml",
        "+++ b/a.yml",
        "@@ -1,3 +1,3 @@ spring:",
        " host: db.example.com",
        "-password: hunter2hunter2",
        "+password: hunter3hunter3",
        " port: 1",
        "\\ No newline at end of file",
        "",
      ],
      [6, 7]
    );
  });

  it("follows each side of the diff on its own", () => {
    patch(
      "a.txt",
      [
        "@@ -1,4 +1,4 @@",
        ` ${BEGIN_KEY}`,
        "-abc",
        `-${END_KEY}`,
        "+def",
        `+${END_KEY}`,
        " after",
      ],
      [1, 2, 3, 4, 5]
    );
  });

  it("hides the end of a key block that starts outside the patch", () => {
    for (const path of ["a.txt", "a.ts"]) {
      patch(
        path,
        ["@@ -9,4 +9,4 @@", ` ${KEY_BODY}`, " Ab3=", ` ${END_KEY}`, "+after"],
        [1, 2, 3]
      );
    }
    patch("a.txt", ["@@ -9,3 +9,3 @@", ` ${KEY_BODY}`, "+hello world"], [1]);
  });

  it("hides a credential git repeats after the hunk header", () => {
    const { text, redacted } = filterPatch(
      "a.properties",
      "@@ -9,2 +9,2 @@ db.password=hunter2\n a=1\n+b=2"
    );
    expect(text).toBe(`@@ -9,2 +9,2 @@ ${REDACTED_LINE}\n a=1\n+b=2`);
    expect(redacted).toBe(1);
  });

  it("matches code paths with the config rules and long random words", () => {
    patch(
      "a.ts",
      [
        "@@ -1,4 +1,4 @@",
        "+// password: hunter2",
        "+const token = getToken();",
        '+password := "hunter2hunter2"',
        `+const a = "${RANDOM_40}";`,
      ],
      [1, 2, 3, 4]
    );
  });

  it("hides a key block that only one side opens, on both sides", () => {
    patch(
      "a.ts",
      ["@@ -1,3 +1,2 @@", `-${BEGIN_KEY}`, `-${KEY_BODY}`, "+Ab3k", " x"],
      [1, 2, 3, 4]
    );
  });

  it("marks the header of a hunk inside an open key block", () => {
    expect(
      filterPatch("a.ts", `@@ -1 +1 @@\n+${BEGIN_KEY}\n@@ -9 +9 @@\n+x`).text
    ).toBe(
      `@@ -1 +1 @@\n+${REDACTED_LINE}\n@@ -9 +9 @@ ${REDACTED_LINE}\n+${REDACTED_LINE}`
    );
  });

  it("reads text without a hunk header, and lines after a backslash", () => {
    for (const path of ["a.ts", "a.txt"]) {
      patch(path, [`+${BEGIN_KEY}`, "+Ab3", `+${END_KEY}`, " x"], [0, 1, 2]);
      patch(
        path,
        [
          "@@@ -1 -1 +1,3 @@@",
          `++${BEGIN_KEY}`,
          "++Ab3",
          `++${END_KEY}`,
          "  x",
        ],
        [1, 2, 3]
      );
      patch(
        path,
        ["@@ -1 +1 @@", "\\ password: hunter2", "\\ No newline at end of file"],
        [1]
      );
    }
  });

  it("hides every line redactSecretLines hides", () => {
    const atoms = [
      ...[BEGIN_KEY, END_KEY, KEY_BODY, "password", "token: ", "_auth=", "="],
      ...[
        "hunter2hunter2",
        '"',
        "'",
        " ",
        "\\",
        "|",
        ">",
        "\r",
        "://a:",
        "b2c@h",
      ],
      ...['<property name="password"', 'value="hunter2x"/>', "Ab3="],
    ];
    const starts = ["+", "-", " ", "++", "\\ ", "", "@@ -1 +1 @@ ", "@@@ -1 "];
    // A linear congruential generator: the same texts on every run.
    let seed = 20_261_223;
    const pick = (list: string[]) => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return list[Math.floor((seed / 2 ** 32) * list.length)] ?? "";
    };
    for (let n = 0; n < 2000; n++) {
      const lines = Array.from(
        { length: 1 + (n % 9) },
        () => pick(starts) + pick(atoms) + pick(atoms) + pick(atoms)
      );
      if (n % 3 > 0) lines.unshift("@@ -1,9 +1,9 @@");
      // Numbered, so that a line of the filtered text is known by its number.
      const text = lines.map((line, i) => `${line} #${i}#`).join("\n");
      const today = redactSecretLines(text).text;
      for (const path of [
        "a.ts",
        "a.yml",
        ["a.yml", "a.csv"],
        ["a.ts", "a.md"],
      ]) {
        const now = filterPatch(path, text).text.split("\n");
        const shown = now.flatMap((line, i) =>
          line.includes(REDACTED_LINE) || today.includes(`#${i}#`) ? [] : [i]
        );
        expect(shown, `${path}\n${text}`).toEqual([]);
      }
    }
  });

  it("reads the header of a CSV column when the hunk starts at line 1", () => {
    patch(
      "u.csv",
      ["@@ -0,0 +1,3 @@", "+user,password", "+bob,hunterlong", "+amy,summer"],
      [2, 3]
    );
    patch(
      "u.csv",
      ["@@ -1,2 +1,2 @@", " user,password", "-bob,hunterlong", "+bob,summer"],
      [2, 3]
    );
  });

  it("hides what any of several paths hides", () => {
    const lines = [
      "@@ -1,2 +1,2 @@",
      " password: opening",
      "+    acmecontinued",
    ];
    for (const paths of [
      ["a.md", "a.yml"],
      ["a.yml", "a.md"],
    ]) {
      const { text, redacted } = filterPatch(paths, lines.join("\n"));
      expect(text).not.toContain("acmecontinued");
      expect(redacted).toBe(2);
    }
  });

  it("fails closed when one of several paths takes too much work", () => {
    const lines = [
      "password:",
      ...Array(150)
        .fill(0)
        .map((_, i) => `${" ".repeat(i + 1)}value:`),
    ];
    const patchText = ["@@ -1 +1 @@", ...lines.map((l) => `+${l}`)].join("\n");
    const [, ...rest] = filterPatch(["a.ts", "a.yml"], patchText).text.split(
      "\n"
    );
    expect(new Set(rest)).toEqual(new Set([`+${REDACTED_LINE}`]));
  });

  it("keeps carriage returns", () => {
    expect(
      filterPatch("a.yml", "@@ -1 +1 @@\r\n+token: hunter2\r\n").text
    ).toBe(`@@ -1 +1 @@\r\n+${REDACTED_LINE}\r\n`);
  });
});
