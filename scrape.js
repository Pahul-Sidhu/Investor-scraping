const fs = require('fs').promises;
const path = require('path');
const puppeteer = require('puppeteer');
const notifier = require('node-notifier');

const { scrapeLinks, cleanup } = require('./index.js');

const LINKS_FILE = path.resolve(__dirname, 'links.json');
const LOAD_MORE_SEL = 'button.btn-xs.sn-light-greyblue-accent-button';
const ROW_SEL = 'table tbody tr';
const INVESTOR_LINK_SEL = 'a.flex-column.pt1.mr3.items-center';

// Global browser for category processing
let globalBrowser = null;

async function initializeCategoryBrowser() {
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
                '--disable-images',
                '--no-first-run'
            ]
        });
    }
    return globalBrowser;
}

async function expandAllInvestorCards(page, opts = {}, investorCount) {
    const { maxNoChangeIterations = 3, clickTimeout = 15000, initialWait = 500 } = opts;

    // small initial wait to let page settle
    //   await page.waitForTimeout(initialWait);

    let lastCount = await page.$$eval(ROW_SEL, els => els.length);
    let stagnationCount = 0;


    while (lastCount < investorCount) {
        const button = await page.$(LOAD_MORE_SEL);

        if (!button) {
            // No button — probably fully loaded or different structure (exit)
            break;
        }

        // Ensure button is visible and enabled
        const visibleAndEnabled = await page.evaluate(btn => {
            const style = window.getComputedStyle(btn);
            const rect = btn.getBoundingClientRect();
            if (!btn) return false;
            return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && !btn.disabled;
        }, button);

        if (!visibleAndEnabled) break;

        try {
            // Click and wait until the number of cards increases
            await Promise.all([
                button.click(),
                page.waitForFunction(
                    (sel, prevCount) => document.querySelectorAll(sel).length > prevCount,
                    { timeout: clickTimeout },
                    ROW_SEL,
                    lastCount
                )
            ]);
            // success — update lastCount
            lastCount = await page.$$eval(ROW_SEL, els => els.length);
            stagnationCount = 0;
            // tiny pause for UI stability
            //   await page.waitForTimeout(200);
        } catch (err) {
            // no new items within timeout or some error
            stagnationCount++;
            if (stagnationCount >= maxNoChangeIterations) {
                // give up after a few failed tries
                break;
            }
            // backoff a bit and try again
            //   await page.waitForTimeout(500);
        }
    }

    return lastCount;
}

async function collectInvestorProfileLinksFromListPage(page) {
    // Extract all links in one evaluation
    const anchors = await page.$$eval(INVESTOR_LINK_SEL, as => as.map(a => a.href));

    // Load scraped data and filter out already scraped links
    const fs = require('fs');
    let scrapedData = JSON.parse(fs.readFileSync('./scraped.json', 'utf8'));

    // Filter out already scraped links and remove duplicates
    const uniqueAnchors = Array.from(new Set(anchors));
    const newLinks = uniqueAnchors.filter(link => !scrapedData[link]);

    console.log(`Found ${anchors.length} total links, ${uniqueAnchors.length} unique, ${newLinks.length} new links to scrape`);
    return newLinks;
}

async function processCategoryPage(browser, url, opts = {}) {
    const page = await browser.newPage();
    try {
        await page.setUserAgent(opts.userAgent || 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36');
        // optional viewport tweak
        await page.setViewport({ width: 1280, height: 900 });

        console.log(`Opening category: ${url}`);
        await page.goto(url, { waitUntil: 'networkidle2', timeout: opts.gotoTimeout || 60000 });

        const investorCount = await page.$eval('.vc-list-header-title h1', el => {
            const match = el.innerText.match(/\((\d+)\)/);
            return match ? parseInt(match[1], 10) : null;
        });

        if (!investorCount || isNaN(investorCount)) {
            console.error(`Failed to extract investor count from ${url}`);
            notifier.notify({
                title: 'Scraping Error',
                message: 'Failed to extract investor count.'
            });
            await page.close();
            return []; // return empty so pipeline can continue
        }

        if (investorCount >= 1600) {
            console.log(`Investors count exceeds 1600 on ${url}`);
            await page.close();
            return []; // return empty so pipeline can continue
        }

        // Expand all cards (click load more)
        const totalCards = await expandAllInvestorCards(page, {
            maxNoChangeIterations: opts.maxNoChangeIterations,
            clickTimeout: opts.clickTimeout
        }, investorCount);
        console.log(`Expanded page — cards count: ${totalCards}`);

        // Collect profile links
        const profileLinks = await collectInvestorProfileLinksFromListPage(page);
        console.log(`Found ${profileLinks.length} profile links on ${url}`);

        await page.close();
        return profileLinks;
    } catch (err) {
        console.error(`Error processing category ${url}:`, err.message || err);
        // Notify about the error
        notifier.notify({
            title: 'Scraping Error',
            message: 'An error occurred during scraping.'
        });
        try { await page.close(); } catch (e) { }
        return []; // return empty so pipeline can continue
    }
}

async function main() {
    try {
        const raw = await fs.readFile(LINKS_FILE, 'utf8');
        const linksJson = JSON.parse(raw);

        // Flatten categories
        const categories = [];
        for (const [stage, arr] of Object.entries(linksJson)) {
            if (!Array.isArray(arr)) continue;
            for (const item of arr) {
                categories.push({ stage, text: item.text, href: item.href, links: item.links || [] });
            }
        }

        if (categories.length === 0) {
            console.error('No categories found in links.json');
            process.exit(1);
        }

        const browser = await initializeCategoryBrowser();

        // Load last scraped info
        const lastScrapedPath = path.resolve(__dirname, 'lastScraped.json');
        let lastScraped;
        let start = 0;

        try {
            lastScraped = JSON.parse(await fs.readFile(lastScrapedPath, 'utf8'));
            if (lastScraped && lastScraped.recorded) {
                console.log(`Last scrape recorded: ${lastScraped.category} at index ${lastScraped.ind}`);
                const startIndex = categories.findIndex(cat => cat.stage === lastScraped.category && cat.text === lastScraped.text);
                if (startIndex !== -1) {
                    categories.splice(0, startIndex);
                    if (categories[0]?.links && lastScraped.ind < categories[0].links.length) {
                        categories[0].links = categories[0].links.slice(lastScraped.ind);
                    }
                    console.log(`Continuing from ${categories[0].text} at index ${lastScraped.ind}`);
                    start = lastScraped.ind;
                } else {
                    console.warn(`Last scraped category not found, starting from the beginning.`);
                }
            }
        } catch (err) {
            console.error(`Failed to read lastScraped.json:`, err.message || err);
            notifier.notify({
                title: 'Scraping Error',
                message: 'An error occurred during scraping.'
            });
            lastScraped = { recorded: false, category: "", ind: 0, text: "" };
        }

        // Process categories
        for (const cat of categories) {
            console.log(`\n=== Stage: ${cat.stage} — ${cat.text} ===`);
            let investorLinks = [];

            if (cat.links && Array.isArray(cat.links) && cat.links.length > 0) {
                console.log(`  -> Using existing links for ${cat.text}`);
                investorLinks = cat.links;
            } else {
                investorLinks = await processCategoryPage(browser, cat.href, {
                    maxNoChangeIterations: 4,
                    clickTimeout: 20000,
                    gotoTimeout: 80000
                });

                if (!investorLinks || investorLinks.length === 0) {
                    console.log(`  -> no investor links found for ${cat.href}, skipping scrapeLinks.`);
                    continue;
                }

                // Update links.json with batch write
                const existingLinks = JSON.parse(await fs.readFile(LINKS_FILE, 'utf8'));
                existingLinks[cat.stage] = existingLinks[cat.stage] || [];
                const index = existingLinks[cat.stage].findIndex(item => item.text === cat.text);
                if (index !== -1) {
                    existingLinks[cat.stage][index].links = investorLinks;
                }
                await fs.writeFile(LINKS_FILE, JSON.stringify(existingLinks, null, 2), 'utf8');
            }

            console.log(`  -> Passing ${investorLinks.length} links to scrapeLinks()`);
            await scrapeLinks(investorLinks, { category: cat.stage, text: cat.text }, start);
            console.log(`  -> scrapeLinks completed for ${cat.text}`);

            // Smaller delay between categories
            await new Promise(r => setTimeout(r, 500));
            start = 0;
        }

    } catch (error) {
        console.error('Fatal error:', error);
        notifier.notify({
            title: 'Scraping Error',
            message: 'An error occurred during scraping.'
        });
        process.exit(1);
    } finally {
        // Clean up all resources
        if (globalBrowser) {
            await globalBrowser.close();
        }
        await cleanup(); // Clean up from index.js
        console.log('All resources cleaned up, scraping completed.');
    }
}

// Handle process termination gracefully
process.on('SIGINT', async () => {
    console.log('Received SIGINT, cleaning up...');
    if (globalBrowser) await globalBrowser.close();
    await cleanup();
    process.exit(0);
});

process.on('SIGTERM', async () => {
    console.log('Received SIGTERM, cleaning up...');
    if (globalBrowser) await globalBrowser.close();
    await cleanup();
    process.exit(0);
});

main().catch(async (err) => {
    console.error('Fatal error:', err);
    notifier.notify({
        title: 'Scraping Error',
        message: 'An error occurred during scraping.'
    });
    if (globalBrowser) await globalBrowser.close();
    await cleanup();
    process.exit(1);
});