const puppeteer = require("puppeteer");

// using puppeteer, go to the link and display everything
(async () => {
    const browser = await puppeteer.launch();
    const page = await browser.newPage();
    const fs = require('fs');
    await page.goto("https://signal.nfx.com/investors");


    const stageIds = [
        "stage-series_a",
        "stage-seed",
        "stage-pre-seed"
    ];

    const results = {};

    for (const id of stageIds) {
        results[id] = await page.evaluate(selector => {
            const container = document.querySelector(`#${selector}`);
            if (!container) return [];

            return Array.from(container.querySelectorAll("ul.vcl-tag-list li a"))
                .map(a => ({
                    text: a.textContent.trim(),
                    href: a.href
                }));
        }, id);
    }

    results["stage-series_b"] = await page.evaluate(() => {
        const container = document.querySelector(".vcl-tag-list-container.collapsed.sn-hover-cursor.pt3");
        if (!container) return [];
        return Array.from(container.querySelectorAll("ul.vcl-tag-list li a"))
            .map(a => ({
                text: a.textContent.trim(),
                href: a.href
            }));
    });

    console.log(results);

    fs.writeFileSync("links.json", JSON.stringify(results, null, 2));
    await browser.close();
})();