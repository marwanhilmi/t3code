import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { parseUrl } from "@t3tools/shared/url";
import { canonicalizeGitCafePullRequestUrl } from "@t3tools/source-control-definitions/registry";

import { sourceControlClients, type ChangeRequestTerminology } from "./sourceControlClients.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const PULL_REQUEST_NUMBER_PATTERN = /^#?(\d+)$/;

export function parsePullRequestReference(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const argument = sourceControlClients.definitions
    .map((definition) => definition.checkoutCommandArgument(trimmed))
    .find((value) => value !== null);
  const normalizedInput = argument?.replace(/^(["'])((?:(?!\1)\S)+)\1$/u, "$2") ?? trimmed;
  if (normalizedInput.length === 0) {
    return null;
  }

  if (
    sourceControlClients.definitions.some((definition) =>
      definition.isChangeRequestReference(normalizedInput),
    ) &&
    sourceControlClients.parseChangeRequestUrl(normalizedInput) !== null
  ) {
    return normalizedInput;
  }

  const numberMatch = PULL_REQUEST_NUMBER_PATTERN.exec(normalizedInput);
  if (numberMatch?.[1]) {
    const number = Number(numberMatch[1]);
    return Number.isSafeInteger(number) && number > 0 ? numberMatch[1] : null;
  }

  return null;
}

/** The thread project's repository, so a bare number resolves to one of its pull requests. */
export function pullRequestLinkProject(identity: RepositoryIdentity | null | undefined) {
  if (!identity) return null;
  const repository =
    identity.displayName ??
    (identity.owner && identity.name ? `${identity.owner}/${identity.name}` : null);
  if (repository === null) return null;
  const definition = sourceControlClients.get(identity.provider ?? "unknown");
  const host = sourceControlClients.changeRequestHost(identity, definition.kind);
  return {
    host,
    repository,
    terminology: definition.changeRequest,
    ...(definition.hostsRepositories === false && identity.webUrl
      ? { baseWebUrl: identity.webUrl }
      : {}),
    webUrl: (number: number) =>
      definition.changeRequestUrl({
        host,
        repository,
        number,
        remoteUrl: identity.locator.remoteUrl,
        webUrl: identity.webUrl,
      }),
  };
}

interface ResolvedLink {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

export function resolveLinkPullRequestInput(
  input: {
    readonly reference: string;
    readonly project: {
      readonly host: string;
      readonly repository: string;
      readonly terminology: ChangeRequestTerminology;
      readonly baseWebUrl?: string | undefined;
      readonly webUrl: (number: number) => string | null;
    } | null;
    readonly hasProject: (reference: ResolvedLink) => boolean;
  },
  resolve: M = mSource,
): { link: ResolvedLink } | { error: string } | null {
  const trimmed = input.reference.trim();
  const parsed =
    sourceControlClients.parseChangeRequestUrl(trimmed) !== null
      ? trimmed
      : parsePullRequestReference(input.reference);
  if (parsed === null) {
    if (input.project?.baseWebUrl) {
      const parsedInput = parseUrl(trimmed);
      const parsedBase = parseUrl(input.project.baseWebUrl);
      if (parsedInput !== null && parsedBase !== null && parsedInput.origin === parsedBase.origin) {
        const prefix = `${parsedBase.pathname.replace(/\/+$/u, "")}/`;
        if (parsedInput.pathname.startsWith(prefix)) {
          const number = Number(
            /^(\d+)(?:\/|$)/u.exec(parsedInput.pathname.slice(prefix.length))?.[1],
          );
          if (Number.isSafeInteger(number) && number > 0) {
            const url = input.project.webUrl(number) ?? trimmed;
            const link: ResolvedLink = {
              host: input.project.host,
              repository: input.project.repository,
              number,
              url,
            };
            if (!input.hasProject(link)) {
              return {
                error: resolve(
                  msg`No project in this environment can read ${{ host: link.host }}/${{ repository: link.repository }}.`,
                ),
              };
            }
            return { link };
          }
        }
      }
    }
    return null;
  }
  const url = sourceControlClients.parseChangeRequestUrl(parsed)?.link;
  if (url !== undefined) {
    if (!input.hasProject({ ...url, url: parsed })) {
      return {
        error: resolve(
          msg`No project in this environment can read ${{ host: url.host }}/${{ repository: url.repository }}.`,
        ),
      };
    }
    return {
      link: {
        host: url.host,
        repository: url.repository,
        number: url.number,
        url: canonicalizeGitCafePullRequestUrl(parsed),
      },
    };
  }
  const number = Number(parsed);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  if (input.project === null) {
    return {
      error: resolve(
        msg(
          "Paste the full pull request URL; this thread has no repository to resolve the number against.",
        ),
      ),
    };
  }
  const webUrl = input.project.webUrl(number);
  const webReference =
    webUrl === null ? undefined : sourceControlClients.parseChangeRequestUrl(webUrl)?.link;
  if (webUrl === null || webReference === undefined) {
    return {
      error: resolve(
        msg`Paste a full URL; this project's host has no known ${{ changeRequest: input.project.terminology.singular }} URL.`,
      ),
    };
  }
  return {
    link: {
      host: webReference.host,
      repository: webReference.repository,
      number: webReference.number,
      url: webUrl,
    },
  };
}
