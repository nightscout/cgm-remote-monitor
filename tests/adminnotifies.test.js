
'use strict';

require('should');
var language = require('../lib/language')();

const ctx = {};

ctx.bus = {};
ctx.bus.on = function mockOn(channel, f) { };
ctx.settings = {};
ctx.settings.adminNotifiesEnabled = true;

const mockJqueryResults = {};
const mockButton = {};

mockButton.click = function() {};
mockButton.css = function() {};
mockButton.show = function() {};

const mockDrawer = {};

const mockJQuery = function mockJquery(p) {
    if (p == '#adminnotifies') return mockButton;
    if (p == '#adminNotifiesDrawer') return mockDrawer;
    return mockJqueryResults;
};

const mockClient = {};

mockClient.translate = language.translate;
mockClient.headers = function () {return {};}

const adminnotifies = require('../lib/adminnotifies')(ctx);

var window = {};
//global.window = window;

window.setTimeout = function () { return; }

describe('adminnotifies', function ( ) {

    after( function tearDown(done) {
        delete global.window;
        done();
    });

    it('should aggregate a message', function () {

        const notify = {
            title: 'Foo'
            , message: 'Bar'
        };

        adminnotifies.addNotify(notify);
        adminnotifies.addNotify(notify);

        const notifies = adminnotifies.getNotifies();

        notifies.length.should.equal(1);
      });

      /*
      it('should display a message', function (done) {

        const notify2 = {
            title: 'FooFoo'
            , message: 'BarBar'
        };

        adminnotifies.addNotify(notify2);
        adminnotifies.addNotify(notify2);

        const notifies = adminnotifies.getNotifies();

        mockJQuery.ajax = function mockAjax() {

            const rVal = notifies;

            rVal.done = function(callback) {
                callback({
                    message: {
                        notifies,
                        notifyCount: notifies.length
                        }
                    });
                return rVal;
            }

            rVal.fail = function() {};

            return rVal;
        }

        const adminnotifiesClient = require('../lib/client/adminnotifiesclient')(mockClient,mockJQuery);

        mockDrawer.html = function (html) {
            console.log(html);
            html.indexOf('You have administration messages').should.be.greaterThan(0);
            html.indexOf('Event repeated 2 times').should.be.greaterThan(0);
            done();
        }

        adminnotifiesClient.prepare();

      });
*/

});
describe('adminnotifies bound', function ( ) {
  function fresh () {
    const bus = { on () {} };
    return require('../lib/adminnotifies')({ bus, settings: { adminNotifiesEnabled: true } });
  }

  it('keeps one notice per kind with a count and a capped sample of addresses', function () {
    const store = fresh();
    for (let i = 0; i < 5000; i++) {
      store.addNotify({ title: 'Failed authentication', message: 'A device at IP address 2001:db8::' + i.toString(16), aggregateKey: 'failed-authentication', sample: '2001:db8::' + i.toString(16) });
    }
    const notifies = store.getNotifies();
    notifies.length.should.equal(1);
    notifies[0].count.should.equal(5000);
    notifies[0].samples.length.should.equal(store.MAX_SAMPLES);
    notifies[0].samples[store.MAX_SAMPLES - 1].should.equal('2001:db8::' + (4999).toString(16));
    notifies[0].message.should.containEql('2001:db8::' + (4999).toString(16));
    notifies[0].should.not.have.property('aggregateKey');
  });

  it('hard-caps distinct messages, evicting the least recently recorded and keeping persistent notices', function () {
    const store = fresh();
    store.addNotify({ title: 'Security issue', message: 'persistent one', persistent: true });
    for (let i = 0; i < store.MAX_NOTIFIES * 5; i++) store.addNotify({ title: 't', message: 'distinct ' + i });
    const notifies = store.getNotifies();
    notifies.length.should.equal(store.MAX_NOTIFIES);
    notifies.some(n => n.persistent).should.equal(true);
    notifies.some(n => n.message === 'distinct 0').should.equal(false);
    notifies.some(n => n.message === 'distinct ' + (store.MAX_NOTIFIES * 5 - 1)).should.equal(true);
  });

  it('looks a repeat up without scanning: many distinct messages stay fast', function () {
    const store = fresh();
    const start = process.hrtime.bigint();
    for (let i = 0; i < 100000; i++) store.addNotify({ title: 't', message: 'distinct ' + i });
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    store.getNotifies().length.should.equal(store.MAX_NOTIFIES);
    ms.should.be.below(2000);
  });
});
