var mongoose = require('mongoose');
var Person = require('../models/person');
var Organization = require('../models/organization');
var websiteUrl = require('./website-url');
var publicComments = require('./comments');

// [profile URL field, older ID field, label, URL prefix for the older ID]. iot_map_admin now stores
// full profile URLs; the ID fields are read only until migrate-social-urls has run.
var socialServices = [
    ['linkedin_url', 'linkedin_id', 'LinkedIn', 'https://www.linkedin.com/in/'],
    ['facebook_url', 'facebook_id', 'Facebook', 'https://www.facebook.com/'],
    ['instagram_url', 'instagram_id', 'Instagram', 'https://www.instagram.com/'],
    ['bluesky_url', 'bluesky_id', 'Bluesky', 'https://bsky.app/profile/'],
    ['mastodon_url', 'mastodon_id', 'Mastodon', 'https://mastodon.social/@'],
    ['x_url', 'x_id', 'X', 'https://x.com/'],
    ['github_url', 'github_id', 'GitHub', 'https://github.com/'],
    ['medium_url', 'medium_id', 'Medium', 'https://medium.com/@'],
    ['threads_url', 'threads_id', 'Threads', 'https://www.threads.net/@'],
    ['tiktok_url', 'tiktok_id', 'TikTok', 'https://www.tiktok.com/@']
];

function text(value) {
    return typeof value === 'string' ? value : '';
}

function organizationId(value) {
    var id = value instanceof mongoose.Types.ObjectId ? value.toHexString() : value;
    return typeof id === 'string' && /^[a-f\d]{24}$/i.test(id) ? id.toLowerCase() : '';
}

function personPath(slug) {
    return text(slug).trim() ? '/people/' + encodeURIComponent(slug) : '';
}

// Explicit public shapes also remove sensitive/unknown data nested inside legacy positions.
function publicPerson(person) {
    return {
        id: String(person._id),
        slug: text(person.slug),
        href: personPath(person.slug),
        name: [text(person.first_name), text(person.last_name)].filter(Boolean).join(' ') || 'Unnamed person',
        title: text(person.title),
        url: websiteUrl(person.url),
        socials: socialServices.flatMap(function (service) {
            var url = websiteUrl(person[service[0]]);
            if (url) { return [{ name: service[2], url: url }]; }
            var id = text(person[service[1]]).trim().replace(/^@/, '');
            return id ? [{ name: service[2], url: service[3] + encodeURIComponent(id) }] : [];
        }),
        positions: (Array.isArray(person.positions) ? person.positions : []).flatMap(function (position, index) {
            if (!position || typeof position !== 'object' || Array.isArray(position)) {
                return typeof position === 'string' && position.trim()
                    ? [{ title: position, company: '', date: '', start_date: '', end_date: '', location: '',
                        current: false, order: index, organization_id: '', organization_slug: '' }]
                    : [];
            }
            return [{
                title: text(position.title),
                company: text(position.company),
                date: text(position.date),
                start_date: text(position.start_date),
                end_date: text(position.end_date),
                location: text(position.location),
                current: position.current === true,
                order: Number.isInteger(position.order) && position.order >= 0 ? position.order : index,
                organization_id: organizationId(position.organization_id),
                organization_slug: ''
            }];
        }).sort(function (a, b) { return a.order - b.order; })
    };
}

async function personWithOrganizations(person) {
    var result = publicPerson(person);
    var ids = [...new Set(result.positions.map(function (position) { return position.organization_id; }).filter(Boolean))];
    var organizations = ids.length ? await Organization.find({
        _id: mongoose.trusted({ $in: ids.map(function (id) { return new mongoose.Types.ObjectId(id); }) })
    }).select('name slug').lean().exec() : [];
    var byId = new Map(organizations.map(function (organization) {
        return [String(organization._id), organization];
    }));
    result.positions = result.positions.map(function (position) {
        var organization = byId.get(position.organization_id);
        return {
            ...position,
            organization_name: organization ? text(organization.name) : '',
            organization_slug: organization ? text(organization.slug) : '',
            organization_href: organization && text(organization.slug).trim()
                ? '/organization/' + encodeURIComponent(organization.slug) : ''
        };
    });
    return result;
}

/**
 * Limits a people query to those shown publicly. Every query for people must go through this, so a
 * person marked private in iot_map_admin appears nowhere: not in lists, search, totals or on
 * organization pages, and their own page is not found. A missing flag counts as public.
 */
function publicOnly(filter) {
    return { ...filter, private: mongoose.trusted({ $ne: true }) };
}

async function peopleForOrganization(organization) {
    var id = organizationId(organization._id);
    if (!id) { throw new Error('Cannot load people for an organization without a valid ID.'); }
    var people = await Person.find(publicOnly({
        'positions.organization_id': mongoose.trusted({ $in: [new mongoose.Types.ObjectId(id), id] })
    })).select('-birthday').sort({ last_name: 1, first_name: 1, _id: 1 }).lean().exec();
    return people.map(publicPerson).map(function (person) {
        var positions = person.positions.filter(function (position) { return position.organization_id === id; });
        return {
            ...person,
            positions: positions.length ? [positions[positions.length - 1]] : []
        };
    }).filter(function (person) { return person.positions.length > 0; });
}

// People listed and counted publicly: those with a position linked to an IoT organization (a
// missing iot_organization flag counts as IoT). Friends of IoT Map who only worked elsewhere are
// left out, and so are private people. Position organization IDs may be stored as BSON or string IDs, so both are matched.
async function iotPeopleFilter() {
    var ids = await Organization.distinct('_id', { iot_organization: mongoose.trusted({ $ne: false }) });
    return publicOnly({
        'positions.organization_id': mongoose.trusted({ $in: ids.concat(ids.map(String)) })
    });
}

async function renderOrganization(req, res, organization) {
    var history = organization.history || {};
    var acquiredByName = text(history.acquired_by).trim();
    var [people, comments, productComments, acquiredByOrganization] = await Promise.all([
        peopleForOrganization(organization),
        publicComments.forEntity('organization', organization._id),
        publicComments.forProducts(organization._id),
        acquiredByName ? Organization.findOne({
            name: acquiredByName, iot_organization: mongoose.trusted({ $ne: false })
        }).select('slug').lean().exec() : null
    ]);
    res.render(req.xhr ? 'organization' : 'organization-page', {
        organization: organization, people: people,
        comments: comments, productComments: productComments,
        acquiredBySlug: acquiredByOrganization ? text(acquiredByOrganization.slug) : ''
    });
}

module.exports = {
    publicPerson: publicPerson,
    publicOnly: publicOnly,
    personWithOrganizations: personWithOrganizations,
    peopleForOrganization: peopleForOrganization,
    iotPeopleFilter: iotPeopleFilter,
    renderOrganization: renderOrganization
};
