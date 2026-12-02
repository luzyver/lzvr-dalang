import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const scripts = fileURLToPath(new URL('../skills/diagram-design/scripts', import.meta.url));

function findPython(): string | undefined {
  for (const cmd of ['python3', 'python']) {
    try {
      execFileSync(cmd, ['--version'], { stdio: 'ignore' });
      return cmd;
    } catch {
      // try the next name
    }
  }
  return undefined;
}
const python = findPython();

// Local fix in diagram-design: report drafts must not leak client folder names from Windows paths.
describe.skipIf(!python)('diagram-design report_issue scrub', () => {
  const scrub = (text: string): string => {
    const code = 'import json,sys; sys.path.insert(0, sys.argv[1]); import report_issue as r; print(json.dumps(r.scrub(sys.argv[2], home="/nonexistent-home")[0]))';
    return JSON.parse(execFileSync(python!, ['-I', '-c', code, scripts, text], { encoding: 'utf8' })) as string;
  };

  it('keeps only the file name of Windows paths with either separator', () => {
    expect(scrub('see D:/clients/acme/report.html')).toBe('see report.html');
    expect(scrub('see C:\\clients\\acme\\x.html')).toBe('see x.html');
    expect(scrub('mixed D:\\clients/acme\\y.svg')).toBe('mixed y.svg');
    expect(scrub('folder D:/clients/acme/')).toBe('folder [path]');
  });

  it('still handles POSIX and UNC paths and leaves ratios alone', () => {
    expect(scrub('/home/u/acme/x.py')).toBe('x.py');
    expect(scrub('\\\\srv\\share\\acme\\z.png')).toBe('z.png');
    expect(scrub('ratio 3:2 ok')).toBe('ratio 3:2 ok');
  });
});
