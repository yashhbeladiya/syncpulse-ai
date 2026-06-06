import axios from "axios";
import { logger } from "../../observability/logger.js";
import type { Member, ResearchSource } from "../../domain/schemas.js";

const PERSONAL_EMAIL_DOMAINS = new Set([
  "gmail.com",
  "yahoo.com",
  "outlook.com",
  "hotmail.com",
  "aol.com",
  "icloud.com",
]);

const HTTP_TIMEOUT_MS = 5_000;

/**
 * Gathers lightweight external signal about a member.
 *
 * KNOWN LIMITATION (flagged for a later phase): GitHub user-search by display
 * name is low precision — it often returns an unrelated account. Treat its
 * output as weak signal until it's correlated against the member's company.
 */
export class ResearchService {
  async research(member: Member): Promise<ResearchSource[]> {
    const results: ResearchSource[] = [];

    if (!member.email || this.isPersonalEmail(member.email)) {
      return results;
    }

    const domain = member.email.split("@")[1];
    if (domain) {
      const company = await this.fetchCompanyInfo(domain);
      if (company) results.push(company);
    }

    if (member.name) {
      const github = await this.fetchGitHubInfo(member.name);
      if (github) results.push(github);
    }

    return results;
  }

  private async fetchCompanyInfo(domain: string): Promise<ResearchSource | null> {
    try {
      const response = await axios.get<string>(`https://www.${domain}`, {
        timeout: HTTP_TIMEOUT_MS,
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; syncPulseAI/1.0; +https://syncpulse.ai)",
        },
      });

      const titleMatch = response.data.match(/<title>(.*?)<\/title>/i);
      const title = titleMatch?.[1] ?? `Company: ${domain}`;

      return {
        type: "company",
        url: `https://www.${domain}`,
        title,
        content: `Company website for ${domain}`,
      };
    } catch (error) {
      logger.debug("Could not fetch company info", {
        domain,
        error: (error as Error).message,
      });
      return null;
    }
  }

  private async fetchGitHubInfo(name: string): Promise<ResearchSource | null> {
    try {
      const response = await axios.get<{ items?: Array<{ login: string; html_url: string; public_repos?: number }> }>(
        `https://api.github.com/search/users?q=${encodeURIComponent(name)} in:name`,
        {
          timeout: HTTP_TIMEOUT_MS,
          headers: { "User-Agent": "syncPulseAI/1.0" },
        },
      );

      const user = response.data.items?.[0];
      if (!user) return null;

      return {
        type: "github",
        url: user.html_url,
        title: `GitHub: ${user.login}`,
        content: `${user.public_repos ?? 0} public repositories`,
      };
    } catch (error) {
      logger.debug("GitHub search failed", { name, error: (error as Error).message });
      return null;
    }
  }

  private isPersonalEmail(email: string): boolean {
    const domain = email.split("@")[1]?.toLowerCase();
    return domain ? PERSONAL_EMAIL_DOMAINS.has(domain) : false;
  }
}
