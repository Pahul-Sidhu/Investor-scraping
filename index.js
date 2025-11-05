const puppeteer = require("puppeteer");
const notifier = require('node-notifier');

// Global browser instance - reuse across all scraping operations
let globalBrowser = null;
let globalPage = null;

async function initializeBrowser() {
    if (!globalBrowser) {
        globalBrowser = await puppeteer.launch({ 
            headless: true,
            args: [
                '--no-sandbox', 
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-web-security',
                '--disable-features=VizDisplayCompositor',
                '--disable-extensions',
                '--disable-plugins',
                '--disable-images', // Skip loading images for faster scraping
                '--disable-javascript', // Only if the site works without JS
                '--no-first-run'
            ]
        });
        
        // Create a single page that we'll reuse
        globalPage = await globalBrowser.newPage();
        
        // Optimize page settings
        await globalPage.setRequestInterception(true);
        globalPage.on('request', (req) => {
            // Block unnecessary resources
            if (req.resourceType() === 'stylesheet' || 
                req.resourceType() === 'font' ||
                req.resourceType() === 'image') {
                req.abort();
            } else {
                req.continue();
            }
        });
        
        await globalPage.setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36');
        await globalPage.setViewport({ width: 1280, height: 900 });
    }
    return { browser: globalBrowser, page: globalPage };
}

async function closeBrowser() {
    if (globalBrowser) {
        await globalBrowser.close();
        globalBrowser = null;
        globalPage = null;
    }
}

function parseMoney(value) {
    if (typeof value !== 'string') return 0;
    const num = parseFloat(value.replace(/[^0-9.]/g, ''));
    const isK = /k/i.test(value);
    const isM = /m/i.test(value);
    const isB = /b/i.test(value);

    if (isB) return Math.round(num * 1_000_000_000);
    if (isM) return Math.round(num * 1_000_000);
    if (isK) return Math.round(num * 1_000);
    return Math.round(num);
}

function isLikelyPersonalWebsite(url) {
    const knownSocials = [
        'twitter.com', 'linkedin.com', 'angel.co', 'crunchbase.com',
        'github.com', 'medium.com', 'facebook.com', 'instagram.com',
        'youtube.com', 'tiktok.com'
    ];

    try {
        const domain = new URL(url).hostname;
        return !knownSocials.some(social => domain.includes(social));
    } catch (e) {
        return false;
    }
}

// Batch file operations
const fs = require('fs').promises;
const fsSync = require('fs');

class BatchFileManager {
    constructor() {
        this.scrapedData = this.loadScrapedData();
        this.pendingWrites = new Map();
        this.writeInterval = setInterval(() => this.flushPendingWrites(), 500); // Flush every 0.5 seconds
    }

    loadScrapedData() {
        const scrapedFilePath = './scraped.json';
        if (fsSync.existsSync(scrapedFilePath)) {
            return JSON.parse(fsSync.readFileSync(scrapedFilePath, 'utf8'));
        }
        return {};
    }

    isAlreadyScraped(link) {
        return !!this.scrapedData[link];
    }

    markAsScraped(link) {
        this.scrapedData[link] = true;
        this.pendingWrites.set('scraped', this.scrapedData);
    }

    saveData(id, data) {
        this.pendingWrites.set(`data_${id}`, { path: `./data/${id}.json`, data });
    }

    updateLastScraped(info) {
        const lastScrapedData = {
            recorded: true,
            category: info.category,
            ind: info.ind,
            text: info.text
        };
        this.pendingWrites.set('lastScraped', lastScrapedData);
    }

    async flushPendingWrites() {
        for (const [key, value] of this.pendingWrites) {
            try {
                if (key === 'scraped') {
                    await fs.writeFile('./scraped.json', JSON.stringify(value, null, 2));
                } else if (key === 'lastScraped') {
                    await fs.writeFile('./lastScraped.json', JSON.stringify(value, null, 2));
                } else if (key.startsWith('data_')) {
                    await fs.writeFile(value.path, JSON.stringify(value.data, null, 2));
                }
            } catch (error) {
                console.error(`Error writing ${key}:`, error);
            }
        }
        this.pendingWrites.clear();
    }

    async close() {
        clearInterval(this.writeInterval);
        await this.flushPendingWrites();
    }

    async flushNow() {
        await this.flushPendingWrites();
    }
}

const fileManager = new BatchFileManager();

const getData = async (link, info, page) => {
    // Check if already scraped
    if (fileManager.isAlreadyScraped(link)) {
        console.log(`Link already scraped: ${link}`);
        return;
    }

    try {
        console.log(`Scraping data for ${link}...`);
        
        // Navigate to the page
        await page.goto(link, { 
            waitUntil: 'domcontentloaded', // Faster than networkidle2
            timeout: 30000 
        });

        const data = {};

        // Get ID from URL
        const url = new URL(link);
        data.id = url.pathname.split('/').pop();

        // Single evaluation to extract most data at once
        const extractedData = await page.evaluate(() => {
            const content = document.querySelector('#sn-react-controlled-content');
            if (!content) return null;

            const result = {};

            // Extract image
            const imageElement = content.querySelector('.contact-card-img');
            result.image = imageElement ? imageElement.src : 'No image found';

            // Extract personal info
            const pInfoElement = content.querySelector('.relative.identity-block');
            if (pInfoElement) {
                const nameElement = pInfoElement.querySelector('.f3');
                if (nameElement) {
                    let rawText = nameElement.textContent.trim();
                    rawText = rawText.replace(/=.+?"/, '').replace(/"\s*\(.+\)/, '');
                    result.name = rawText.replace(/"/g, '').split('(')[0].trim();
                }

                const divs = pInfoElement.querySelectorAll('div');
                if (divs[2]) {
                    const otherInfoElements = divs[2].querySelectorAll('div');
                    
                    // Extract type
                    if (otherInfoElements[0]) {
                        const spans = otherInfoElements[0].querySelectorAll('span');
                        result.type = Array.from(spans).map(span => span.textContent.trim()).filter(text => text);
                    }
                    
                    // Extract bio
                    if (otherInfoElements[1]) {
                        result.bio = otherInfoElements[1].textContent.trim();
                    }
                    
                    // Extract location
                    if (otherInfoElements[2]) {
                        const locSpans = otherInfoElements[2].querySelectorAll('span');
                        if (locSpans[2]) {
                            result.location = locSpans[2].textContent.trim();
                        }
                    }
                }

                // Extract professional info
                const professionalInfoElement = pInfoElement.nextElementSibling;
                if (professionalInfoElement) {
                    const professionalInfoElements = professionalInfoElement.querySelectorAll('div');
                    
                    // Extract firm and position
                    if (professionalInfoElements[1]) {
                        const contentElements = professionalInfoElements[1].querySelectorAll('div');
                        if (contentElements[2]) {
                            const children = contentElements[2].querySelectorAll('span');
                            const dataElement = children[0];
                            if (dataElement) {
                                const firmElement = dataElement.querySelector("a");
                                const firmText = firmElement ? firmElement.textContent.trim() : null;
                                let fullText = dataElement.textContent.trim();
                                let positionText = firmText ? fullText.replace(firmText, "").trim() : null;
                                positionText = positionText ? positionText.replace(/^"|"$/g, '') : null;
                                
                                result.firm = firmText;
                                result.position = positionText;
                            }
                        }
                    }

                    // Extract investment range
                    if (professionalInfoElements[7]) {
                        const values = professionalInfoElements[7].textContent.trim();
                        const rangeValues = values.split("-");
                        if (rangeValues.length === 2) {
                            result.investmentRange = {
                                min: rangeValues[0],
                                max: rangeValues[1]
                            };
                        }
                    }
                }
            }

            // Extract specialities
            const specialityElements = content.querySelectorAll('.vc-list-chip');
            result.specialities = Array.from(specialityElements).map(el => el.textContent.trim());

            // Extract social links
            const social = {};
            const socialElements = content.querySelectorAll('.sn-linkset a');
            Array.from(socialElements).forEach(link => {
                const href = link.href;
                if (href.includes('twitter')) social.twitter = href;
                else if (href.includes('linkedin')) social.linkedin = href;
                else if (href.includes('angel')) social.angel = href;
                else if (href.includes('crunchbase')) social.crunchbase = href;
                else {
                    // Check if it's a personal website (simplified check)
                    const knownSocials = ['twitter.com', 'linkedin.com', 'angel.co', 'crunchbase.com'];
                    const domain = new URL(href).hostname;
                    if (!knownSocials.some(social => domain.includes(social))) {
                        social.website = href;
                    }
                }
            });
            result.social = social;

            // Extract networks
            try {
                const sideContainer = content.querySelector('.sn-margin-top-30');
                if (sideContainer && sideContainer.nextElementSibling && sideContainer.nextElementSibling.nextElementSibling) {
                    const networkContainer = sideContainer.nextElementSibling.nextElementSibling;
                    const networkElements = networkContainer.querySelectorAll('div');
                    if (networkElements[1]) {
                        const contentElements = networkElements[1].querySelectorAll('div');
                        result.networks = Array.from(contentElements)
                            .map(el => {
                                const firstDiv = el.querySelector('.sn-yellow-text');
                                return firstDiv ? firstDiv.textContent.trim() : null;
                            })
                            .filter(text => text);
                    }
                }
            } catch (error) {
                // Ignore network extraction errors
            }

            // Extract investments
            try {
                const table = content.querySelector('table');
                if (table) {
                    const body = table.querySelector('tbody');
                    const rows = body.querySelectorAll('tr');
                    result.investments = Array.from(rows).map(row => {
                        const cells = row.querySelectorAll('td');
                        if (cells.length > 1) {
                            const rowData = {
                                company: cells[0].textContent.trim()
                            };

                            const secondCellDivs = cells[1].querySelectorAll('div');
                            const investments = [];
                            let total = 0;

                            Array.from(secondCellDivs).forEach(div => {
                                const allParts = Array.from(div.childNodes)
                                    .filter(node => node.nodeType === Node.TEXT_NODE)
                                    .map(node => node.textContent.trim())
                                    .filter(text => text.length > 0);

                                if (allParts.length >= 3) {
                                    const amount = allParts[2];
                                    investments.push({
                                        stageRound: allParts[0],
                                        date: allParts[1],
                                        amount: amount
                                    });
                                    // Note: parseMoney will be called outside this function
                                }
                            });

                            rowData.investments = investments;
                            return rowData;
                        }
                        return null;
                    }).filter(row => row);
                }
            } catch (error) {
                // Ignore investment extraction errors
            }

            return result;
        });

        // Process the extracted data
        if (extractedData) {
            Object.assign(data, extractedData);
            
            // Process investment range
            if (data.investmentRange) {
                data.investmentRange.min = parseMoney(data.investmentRange.min);
                data.investmentRange.max = parseMoney(data.investmentRange.max);
            }

            // Process investment amounts
            if (data.investments) {
                data.investments.forEach(inv => {
                    let total = 0;
                    if (inv.investments) {
                        inv.investments.forEach(item => {
                            item.amount = parseMoney(item.amount);
                            total += item.amount;
                        });
                    }
                    inv.total = total;
                });
            }
        }

        console.log(`Data scraped for ${link}:`, data);

        // Use batch file operations
        if (Object.keys(data).length <= 1) return;
        fileManager.saveData(data.id, data);
        fileManager.markAsScraped(link);
        fileManager.updateLastScraped(info);
        await fileManager.flushNow();

    } catch (error) {
        notifier.notify({
            title: 'Scraping Error',
            message: 'Error scraping data for ' + link,
            sound: true
        });
        console.error("Error scraping data for " + link, error);
        // Notify about the error
        // Cleanup
        await closeBrowser();
        await fileManager.close();
        process.exit(1);
    }
};

// Concurrent scraping with rate limiting
const scrapeLinks = async (links, info, start) => {
    const { page } = await initializeBrowser();
    
    // Process links with controlled concurrency
    const BATCH_SIZE = 1; // Keep it 1 since we're using a single page
    const DELAY_BETWEEN_REQUESTS = 1000; // 1 second delay
    
    for (let i = 0; i < links.length; i += BATCH_SIZE) {
        const batch = links.slice(i, i + BATCH_SIZE);
        
        await Promise.all(batch.map(async (link, batchIndex) => {
            await getData(link, {
                category: info.category,
                ind: i + batchIndex + start,
                text: info.text
            }, page);
        }));
        
        // Add delay between batches
        if (i + BATCH_SIZE < links.length) {
            await new Promise(resolve => setTimeout(resolve, DELAY_BETWEEN_REQUESTS));
        }
    }
};

// Export cleanup function
const cleanup = async () => {
    await fileManager.close();
    await closeBrowser();
};

exports.scrapeLinks = scrapeLinks;
exports.cleanup = cleanup;