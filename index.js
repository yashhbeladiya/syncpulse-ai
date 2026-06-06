import pkg from '@slack/bolt';
const { App } = pkg;
import { WebClient } from '@slack/web-api';
import { ChatOpenAI } from '@langchain/openai';
import { ChatPromptTemplate } from '@langchain/core/prompts';
import express from 'express';
import dotenv from 'dotenv';
import axios from 'axios';

import { initializeDatabase, saveAnalysisToDatabase, markAnalysisAsPosted, closeDatabase } from './db.js';

dotenv.config();

const log = {
    info: (msg, ...args) => console.log(`INFO: ${msg}`, ...args),
    error: (msg, ...args) => console.error(`ERROR: ${msg}`, ...args),
    debug: (msg, ...args) => process.env.NODE_ENV === 'development' && console.debug(`DEBUG: ${msg}`, ...args),
}

class syncPulseAI {
    constructor() {
        this.app = express();
        this.slackApp = new App({
            token: process.env.SLACK_BOT_TOKEN,
            signingSecret: process.env.SLACK_SIGNING_SECRET,
            socketMode: true,
            appToken: process.env.SLACK_APP_TOKEN,
            logLevel: 'debug',
        });
        this.slackClient = new WebClient(process.env.SLACK_BOT_TOKEN);
        this.llm = new ChatOpenAI({
            modelName: 'gpt-4',
            temperature: 0.3,
            apiKey: process.env.OPENAI_API_KEY,
        });

        this.setupSlackEvents();

        this.setupExpress();
    }

    setupSlackEvents() {
        this.slackApp.event('team_join', async ({ event }) => {
            try {
                log.info('New user joined:', event.user.real_name || event.user.name);
                const userInfo = await this.getUserInfo(event.user.id);
                await this.analyzeAndPostMember(userInfo);
            } catch (error) {
                log.error('Error handling team_join event:', error);
            }
        });

        this.slackApp.event('member_joined_channel', async ({ event }) => {
            try {
                if (event.channel_type !== 'C') return; // Only analyze if it's a public channel
                log.info('User joined channel:', event.user, 'Channel:', event.channel);
                const userInfo = await this.getUserInfo(event.user);
                await this.analyzeAndPostMember(userInfo);
            } catch (error) {
                log.error('Error handling member_joined_channel event:', error);
            }
        });

        this.slackApp.error (async (error) => {
            log.error('Slack App Error:', error);
        });
    }

    setupExpress() {
        this.app.use(express.json());

        this.app.get('/health', (req, res) => {
            res.json({ status: 'syncPulseAI is running', timestamp: new Date().toISOString() });
        });

        if (process.env.NODE_ENV === 'development') {
            this.app.post('/test/analyze-member', async (req, res) => {
                try {
                    const { memberInfo } = req.body;
                    if (!memberInfo) {
                        return res.status(400).json({ error: 'memberInfo is required in the request body' });
                    }
                    const analysis = await this.analyzeAndPostMember(memberInfo);
                    res.json({ success: true, analysis, timestamp: new Date().toISOString() });
                } catch (error) {
                    log.error('Error in test analyze-member endpoint:', error);
                    res.status(500).json({ error: 'Internal Server Error' });
                }
            });
        }

        this.app.use((err, req, res, next) => {
            log.error('Express error', err.message)
            res.status(500).json({ error: 'Internal server error' })
        });
    }

    async getUserInfo(userId) {
        try {
            const response = await this.slackClient.users.info({ user: userId });
            const userInfo = response.user;
            return {
                id: userInfo.id,
                name: userInfo.real_name || userInfo.name,
                username: userInfo.name,
                email: userInfo.profile?.email,
                title: userInfo.profile?.title,
                timezone: userInfo.tz,
                profile: {
                    firstName: userInfo.profile?.first_name,
                    lastName: userInfo.profile?.last_name,
                    statusText: userInfo.profile?.status_text,
                }
            }
        } catch (error) {
            log.error('Error fetching user info:', error);
            throw error;
        }
    }

    async analyzeAndPostMember(memberInfo) {
        let analysisId = null;
        try {
            log.info(`Analyzing member ${memberInfo.name} (${memberInfo.id})`);
            const researchData = await this.fetchResearchData(memberInfo);
            const analysis = await this.analyzeWithAI(memberInfo, researchData);
            log.info(`Analysis for member ${memberInfo.name} completed. Saving to database...`);
            analysisId = await saveAnalysisToDatabase(memberInfo, analysis, researchData);
            log.info(`Analysis for member ${memberInfo.name} saved to database with ID ${analysisId}. Posting to Slack...`);
            await this.postAnalysisToSlack(memberInfo, analysis, researchData);
            log.info(`Analysis for member ${memberInfo.name} posted to Slack successfully.`);
            if (analysisId) {
                await markAnalysisAsPosted(analysisId);
            }

        } catch (error) {
            log.error(`Error analyzing and posting member ${memberInfo.name}:`, error);
            if (analysisId) {
                log.info(`Analysis ID ${analysisId} saved to database for member ${memberInfo.name}, but failed to post to Slack. Will retry posting later.`);
            }
            throw error;
        }
    }

    async fetchResearchData(memberInfo) {
        const results = [];
        try {
            if (memberInfo.email && !this.isPersonalEmail(memberInfo.email)) {
                const domain = memberInfo.email.split('@')[1];
                log.info(`Fetching company information for domain ${domain}...`);
                const companyInfo = await this.fetchCompanyInfo(domain);
                if (companyInfo) {
                    results.push({ type: 'company', data: companyInfo });
                }
                if (memberInfo.name) {
                    const githubInfo = await this.fetchGitHubInfo(memberInfo.name);
                    if (githubInfo) {
                        results.push({ type: 'github', data: githubInfo });
                    }
                }
            }
        } catch (error) {
            log.error('Error fetching research data:', error);
        }
        return results;
    }

    async fetchCompanyInfo(domain) {
        try {
            const response = await axios.get(`https://www.${domain}`, { 
                timeout: 5000, 
                headers: { 'User-Agent': 'Mozilla/5.0 (compatible; syncPulseAI/1.0; +https://syncpulse.ai)' } 
            });

            const titleMatch = response.data.match(/<title>(.*?)<\/title>/i);
            const title = titleMatch ? titleMatch[1] : `Company: ${domain}`;
            return {
                url: `https://www.${domain}`,
                title: title,
                content: `Company website for ${domain}`,
            }
        } catch (error) {
            log.error('Error fetching company info:', error);
            throw error;
        }
    }

    async fetchGitHubInfo(name) {
        try {
            const response = await axios.get(`https://api.github.com/search/users?q=${encodeURIComponent(name)} in:name`, {
                headers: { 'User-Agent': 'syncPulseAI/1.0' },
                timeout: 5000,
            });

            if (response.data.items && response.data.items.length > 0) {
                const user = response.data.items[0];
                return {
                    url: user.html_url,
                    title: `GitHub: ${user.login}`,
                    content: `${user.public_repos} public repositories`,
                }
            }
        } catch (error) {
            log.error('Error fetching GitHub info:', error);
            throw error;
        }
    }

    async analyzeWithAI(memberInfo, researchData) {
        const prompt = ChatPromptTemplate.fromTemplate(
            `Analyze this new community member for fit with our commercial 
            product.

            Company: ${process.env.COMPANY_NAME || 'Your Company'}
            Product: ${process.env.COMPANY_PRODUCT || 'Your Product'}

            Member:
            - Name: {name}
            - Email: {email}
            - Title: {title}

            Research Data:
            {research}

            Provide a JSON response with:
            - fitScore (0-100): likelihood they'd be interested in our product
            - insights: array of 3-5 key observations
            - recommendations: array of 2-4 engagement suggestions

            Consider job title, company size, technical background, and budget 
            authority.`
            );
        
        try {
            const reseachSummary = researchData.length > 0 
            ? researchData.map(r => `- ${r.type.toUpperCase()}: ${r.data.title} (${r.data.url})`).join('\n')
            : 'No additional research data found.';
            // invoke the langchain
            const chain = prompt.pipe(this.llm);
            const response = await chain.invoke({
                name: memberInfo.name,
                email: memberInfo.email || 'N/A',
                title: memberInfo.title || 'N/A',
                research: reseachSummary,
            });

            const responseText = response.content || response;

            const cleanedResponse = responseText.replace(/```json\n?|\n?```/g, '').trim();

            const analysis = JSON.parse(cleanedResponse);

            const fitScore = Math.max(0, Math.min(100, analysis.fitScore || 50));
            const insights = Array.isArray(analysis.insights) ? analysis.insights : ['Analysis completed'];
            const recommendations = Array.isArray(analysis.recommendations) 
            ? analysis.recommendations : ['Follow up with this member to learn more about their needs.'];

            return {
                fitScore,
                insights,
                recommendations
            }

        } catch (error) {
            log.error('Error analyzing with AI:', error);
            return {
                fitScore: 0,
                insights: ['Unable to analyze member due to an error.'],
                recommendations: ['Manually review this member for potential engagement.']
            }
            throw error;
        }
    }

    async postAnalysisToSlack(memberInfo, analysis, researchData) {
        const color = analysis.fitScore >= 80 ? '#36a64f'
            : analysis.fitScore >= 60 ? '#ffb84d'
                : analysis.fitScore >= 40 ? '#ff9500' : '#ff4444';

        const blocks = [
            {
                type: 'header',
                text: {
                    type: 'plain_text',
                    text: `New Member Analysis: ${memberInfo.name}`,
                    emoji: true
                }
            },
            {
                type: 'section',
                fields: [
                    {
                        type: 'mrkdwn',
                        text: `*Fit Score:*\n${analysis.fitScore}%`
                    },
                    {
                        type: 'mrkdwn',
                        text: `*Email:*\n${memberInfo.email || 'N/A'}`
                    },
                    {
                        type: 'mrkdwn',
                        text: `*Title:*\n${memberInfo.title || 'N/A'}`
                    }
                ]
            },
        ];

        if (analysis.insights && analysis.insights.length > 0) {
            blocks.push({
                type: 'section',
                text: {
                    type: 'mrkdwn',
                    text: `*Key Insights:*\n${analysis.insights.map(i => `• ${i}`).join('\n')}`
                }
            });
        }

        if (analysis.recommendations && analysis.recommendations.length > 0) {
            blocks.push({
                type: 'section',
                text: {
                    type: 'mrkdwn',
                    text: `*Engagement Recommendations:*\n${analysis.recommendations.map(r => `• ${r}`).join('\n')}`
                }
            });
        }

        blocks.push({
            type: 'context',
            elements: [
                {
                    type: 'mrkdwn',
                    text: `Analysis generated on ${new Date().toLocaleString()}`
                }
            ]
        });

        try {
            await this.slackClient.chat.postMessage({
                channel: process.env.SLACK_PRIVATE_CHANNEL_ID,
                text: `New member analysis for ${memberInfo.name} with fit score ${analysis.fitScore}%`,
                attachments: [
                    {
                        color: color,
                        blocks: blocks
                    }
                ]
            });

            log.info(`Posted analysis for member ${memberInfo.name} to Slack channel ${process.env.SLACK_CHANNEL_ID}`);
        } catch (error) {
            log.error('Error posting analysis to Slack:', error);
            throw error; 
        }
    }

    isPersonalEmail(email) {
        const personalDomains = ['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'aol.com'];
        const domain = email.split('@')[1].toLowerCase();
        return personalDomains.includes(domain);
    }

    async start() {
        try {
            log.info('Starting syncPulseAI...');
            log.info('initializing database connection...');
            await initializeDatabase();
            log.info('Database connection initialized successfully.');
            
            const port = process.env.PORT || 3000;
            this.app.listen(port, () => {
                log.info(`syncPulseAI Express server is running on port ${port}`);
            });
            
            await this.slackApp.start();
            log.info('syncPulseAI Slack app is running in Socket Mode');

            if (process.env.NODE_ENV === 'development') {
                log.info(`Test endpoint: POST http://localhost:${port}/test/analyze-member`);
            }

        } catch (error) {
            log.error('Error starting syncPulseAI:', error);
            process.exit(1);
        }
    }

    async stop() {
        try {
            log.info('Stopping syncPulseAI...');
            await this.slackApp.stop();

            if (this.server) {
                await new Promise((resolve) => this.server.close(resolve));
            }
            await closeDatabase();
            log.info('syncPulseAI Slack app stopped successfully.');
            process.exit(0);
        } catch (error) {
            log.error('Error stopping syncPulseAI:', error);
            process.exit(1);
        }
    }
}

const syncPulseInstance = new syncPulseAI();
syncPulseInstance.start().catch(error => {
    log.error('Fatal error starting syncPulseAI:', error);
    process.exit(1);
});
process.on('SIGINT', () => syncPulseInstance.stop());
process.on('SIGTERM', () => syncPulseInstance.stop());

export default syncPulseInstance;



