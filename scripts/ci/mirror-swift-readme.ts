/**
 * SemVer tag validation and deterministic README generation for the
 * `davideast/pyric-swift` SwiftPM distribution mirror.
 */

export const DEFAULT_MIRROR_BRANCH = 'main';
export const SOURCE_SUBDIR = 'packages/swift-client';
export const SOURCE_REPO_HTTPS_URL = 'https://github.com/davideast/pyric';
export const MIRROR_REPO_HTTPS_URL = 'https://github.com/davideast/pyric-swift.git';
export const SEMVER_TAG_PATTERN = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function isValidSemverTag(tag: string): boolean {
  if (!SEMVER_TAG_PATTERN.test(tag)) {
    return false;
  }
  if (tag.includes('..') || tag.endsWith('.') || tag.endsWith('-')) {
    return false;
  }
  const dashIndex = tag.indexOf('-');
  if (dashIndex !== -1) {
    const prerelease = tag.slice(dashIndex + 1);
    const segments = prerelease.split('.');
    if (segments.some((segment) => segment.length === 0)) {
      return false;
    }
  }
  return true;
}

export function validateSemverTag(tag: string): string {
  if (!isValidSemverTag(tag)) {
    throw new Error(
      `Invalid SwiftPM SemVer tag "${tag}". Expected format matching ${SEMVER_TAG_PATTERN.source} (for example v0.1.0-alpha.39; rules-v* tags are rejected).`,
    );
  }
  return tag;
}

export function extractSwiftLibraryProducts(packageSwiftSource: string): string[] {
  const products: string[] = [];
  const pattern = /\.library\s*\(\s*name:\s*"([^"]+)"/g;
  for (const match of packageSwiftSource.matchAll(pattern)) {
    const name = match[1];
    if (name !== undefined && !products.includes(name)) {
      products.push(name);
    }
  }
  return products;
}

export interface MirrorReadmeInput {
  readonly sourceRef: string;
  readonly sourceCommit: string;
  readonly tag?: string;
  readonly products: readonly string[];
  readonly upstreamReadme?: string;
}

export function renderMirrorReadme(input: MirrorReadmeInput): string {
  const shortSha = input.sourceCommit.slice(0, 12);
  const products = input.products.length > 0 ? input.products : ['PyricFirestore'];
  const primaryProduct = products[0] ?? 'PyricFirestore';
  const provenanceRef = input.tag ?? input.sourceRef;

  let packageDependencyLine: string;
  let xcodeVersionGuidance: string;
  if (input.tag !== undefined) {
    const semverWithoutV = input.tag.slice(1);
    packageDependencyLine = `    .package(url: "${MIRROR_REPO_HTTPS_URL}", from: "${semverWithoutV}"),`;
    xcodeVersionGuidance = `Select the version rule (for example **Exact Version** \`${semverWithoutV}\` or **Up to Next Minor Version**) and add the library products your target needs.`;
  } else {
    packageDependencyLine = `    .package(url: "${MIRROR_REPO_HTTPS_URL}", branch: "${DEFAULT_MIRROR_BRANCH}"),`;
    xcodeVersionGuidance = `Select branch \`${DEFAULT_MIRROR_BRANCH}\` (or a tagged release version) and add the library products your target needs.`;
  }

  const productListLines = products.map((product) => `- \`${product}\``);
  const sections: string[] = [
    '# Pyric Swift Client (SwiftPM Mirror)',
    '',
    `This repository is an automated, read-only Swift Package Manager distribution mirror of \`${SOURCE_SUBDIR}\` from [davideast/pyric](${SOURCE_REPO_HTTPS_URL}).`,
    '',
    `Do not open issues or pull requests here. Report bugs, request features, and submit changes in [${SOURCE_REPO_HTTPS_URL}](${SOURCE_REPO_HTTPS_URL}).`,
    '',
    '## Installation',
    '',
    '### Swift Package Manager (`Package.swift`)',
    '',
    '```swift',
    'dependencies: [',
    packageDependencyLine,
    '],',
    'targets: [',
    '    .target(',
    '        name: "YourApp",',
    '        dependencies: [',
    `            .product(name: "${primaryProduct}", package: "pyric-swift"),`,
    '        ]',
    '    ),',
    ']',
    '```',
    '',
    '### Xcode',
    '',
    `1. Open **File -> Add Package Dependencies...**`,
    `2. Enter \`${MIRROR_REPO_HTTPS_URL}\`.`,
    `3. ${xcodeVersionGuidance}`,
    '',
    '## Available Library Products',
    '',
    ...productListLines,
    '',
    '## Mirror Provenance',
    '',
    `- Source repository: [${SOURCE_REPO_HTTPS_URL}](${SOURCE_REPO_HTTPS_URL})`,
    `- Source path: \`${SOURCE_SUBDIR}\``,
    `- Source ref: \`${provenanceRef}\``,
    `- Source commit: [\`${shortSha}\`](${SOURCE_REPO_HTTPS_URL}/commit/${input.sourceCommit}) (\`${input.sourceCommit}\`)`,
    '',
    '## License',
    '',
    'Licensed under the Apache License, Version 2.0. See [`LICENSE`](LICENSE).',
  ];

  const generated = `${sections.join('\n')}\n`;
  if (input.upstreamReadme !== undefined && input.upstreamReadme.trim().length > 0) {
    return `${generated}\n---\n\n${input.upstreamReadme.trimStart()}`;
  }
  return generated;
}
