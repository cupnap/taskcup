import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const numeric = String.raw`(?:0|[1-9]\d*)`;
const identifier = String.raw`(?:${numeric}|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)`;
const versionPattern = new RegExp(String.raw`^(${numeric})\.(${numeric})\.(${numeric})(?:-(${identifier}(?:\.${identifier})*))?$`);

function parse(version) {
  const match = version.length <= 128 && !/\s/.test(version) && versionPattern.exec(version);
  if (!match) return null;
  return { numbers: match.slice(1, 4), prerelease: match[4]?.split('.') };
}

export function validateTag(ref, packageVersion) {
  const prefix = 'refs/tags/v';
  const version = ref.slice(prefix.length);
  if (!ref.startsWith(prefix) || !parse(version)) {
    throw new Error('Expected a Docker-compatible SemVer version tag');
  }
  if (version !== packageVersion) {
    throw new Error('Release tag does not match package.json');
  }
  return version;
}

function compareIdentifiers(left, right) {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) return Math.sign(left.length - right.length) || compareText(left, right);
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return compareText(left, right);
}

function compareText(left, right) {
  if (left === right) return 0;
  return left > right ? 1 : -1;
}

function compareVersions(left, right) {
  for (const [index, part] of left.numbers.entries()) {
    const comparison = compareIdentifiers(part, right.numbers[index]);
    if (comparison) return comparison;
  }
  if (!left.prerelease || !right.prerelease) {
    return Number(!left.prerelease) - Number(!right.prerelease);
  }
  const commonLength = Math.min(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < commonLength; index++) {
    const comparison = compareIdentifiers(left.prerelease[index], right.prerelease[index]);
    if (comparison) return comparison;
  }
  return Math.sign(left.prerelease.length - right.prerelease.length);
}

export function aliases(version, tags) {
  const candidate = parse(version);
  if (!candidate) throw new Error('Expected a Docker-compatible SemVer version');
  const [major, minor] = candidate.numbers;
  const available = tags.filter(tag => tag.startsWith('v')).map(tag => parse(tag.slice(1))).filter(Boolean);
  const sameMinor = available.filter(({ numbers }) => numbers[0] === major && numbers[1] === minor);
  const minorCandidates = candidate.prerelease ? sameMinor : sameMinor.filter(other => !other.prerelease);
  const result = [];
  if (!minorCandidates.some(other => (candidate.prerelease && !other.prerelease) || compareVersions(other, candidate) > 0)) {
    result.push(`${major}.${minor}`);
  }
  if (!candidate.prerelease && !available.some(other => !other.prerelease && compareVersions(other, candidate) > 0)) {
    result.push('latest');
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] === 'published-aliases') {
    const tags = readFileSync(0, 'utf8').trim().split('\n');
    console.log(aliases(process.argv[3], tags).join('\n'));
  } else {
    const packageVersion = JSON.parse(readFileSync('package.json', 'utf8')).version;
    const version = validateTag(process.env.GITHUB_REF, packageVersion);
    appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\nprerelease=${Boolean(parse(version).prerelease)}\n`);
  }
}
